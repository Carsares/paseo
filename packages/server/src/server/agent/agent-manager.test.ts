import { createIdleRuntimeCleanup } from "./idle-runtime-cleanup/index.js";
import { createFinishObservation } from "./finish-subscriptions/internal/observation.js";
import {
  prepareAgentMessage,
  formatAgentMessage,
  formatSystemNotificationPrompt,
  createAgentMessageDelivery,
} from "./agent-messages/index.js";
import { createLifecyclePreparation } from "./restart-recovery/lifecycle-preparation.js";
import pino from "pino";
import { describe, expect, test, vi, onTestFinished } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";
import {
  AgentManager,
  AgentManagerShuttingDownError,
  commandMayHaveChangedExternalState,
  topicFollowupRunOptions,
  type AgentManagerEvent,
  type ManagedAgent,
} from "./agent-manager.js";
import { AgentStorage, parseStoredAgentRecord } from "./agent-storage.js";
import {
  createFinishSubscriptions,
  createJsonFinishSubscriptionStore,
  type FinishSubscription,
} from "./finish-subscriptions/index.js";
import { createPaseoToolCatalog } from "./tools/paseo-tools.js";
import { WorkspaceTaskLedgerStore } from "./task-ledger/index.js";
import { runWithTaskDispatchAdmission } from "./task-ledger/admission.js";
import { AgentTurnStartCanceledError, AgentTurnStartRejectedError } from "./agent-sdk-types.js";
import { ForegroundPromptStart } from "./agent-run-state.js";
import { CodexAppServerAgentSession } from "./providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./providers/codex/test-utils/fake-app-server.js";
import { mapCodexToolCallFromThreadItem } from "./providers/codex/tool-call-mapper.js";
import { InMemoryAgentTimelineStore } from "./agent-timeline-store.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import { buildStoredAgentPayload, toAgentPayload } from "./agent-projections.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { projectTimelineRows } from "./timeline-projection.js";
import {
  AGENT_PROFILE_ID_LABEL,
  EXPLICIT_PARENT_REPORTING,
  getOpenAgentTabLabel,
  MAIN_PRIOR_MODE_ID_LABEL,
  LEAD_COMMIT_POLICY_LABEL,
  LEAD_PLAYBOOK_LABEL,
  PARENT_AGENT_ID_LABEL,
  PARENT_REPORTING_LABEL,
  PARENT_SERVER_ID_LABEL,
  RESIDENT_AGENT_LABEL,
  RESIDENT_INBOX_BYPASS_LABEL,
  RESIDENT_KEEPALIVE_LABEL,
  RESIDENT_ROLE_LABEL,
  RESIDENT_SLUG_LABEL,
  WORKSPACE_MAIN_ROLE,
  WORKSPACE_ROLE_LABEL,
} from "@getpaseo/protocol/agent-labels";
import {
  MAIN_CONTROL_DOWNGRADE_NOTICE,
  MAIN_CONTROL_DRIFT_REMINDER,
  MAIN_CONTROL_PROMPT_HEADER,
  WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES,
  stripMainControlPromptHeader,
  REMOTE_HIERARCHY_DEPTH_LABEL,
  TASK_ID_LABEL,
  TOPIC_ROOT_MESSAGE_ID_LABEL,
} from "./hierarchy-policy.js";
import { AgentTurnBusyError, sendPreparedPromptToAgent, startAgentRun } from "./agent-prompt.js";
import { runRewindDirectoryWriter } from "../agent-rewind-scope.js";
import { CheckpointService } from "./checkpoints/checkpoint-service.js";
import { stableKey } from "./checkpoints/store.js";
import { StaleProviderSessionError } from "./stale-provider-session-error.js";
import { ensureAgentLoaded, ensureUnarchivedAgentLoaded } from "./agent-loading.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
  AgentTimelineStore,
} from "./agent-timeline-store-types.js";
import type {
  AgentClient,
  AgentCreateSessionOptions,
  AgentDraftControls,
  AgentOptionControl,
  AgentPermissionRequest,
  AgentLaunchContext,
  AgentMetric,
  AgentPromptInput,
  AgentProvider,
  AgentPersistenceHandle,
  AgentRunOptions,
  AgentResumeSessionOptions,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentSlashCommand,
  AgentStreamEvent,
  AgentTimelineItem,
  ImportProviderSessionInput,
  ImportProviderSessionContext,
  ResolveAgentDefaultModeInput,
} from "./agent-sdk-types.js";
import type { PaseoToolCatalog } from "./tools/types.js";
import type { ProviderDefinition } from "./provider-registry.js";
import { mergeProviderOptions } from "./provider-options.js";

import { OpenCodeV2AgentClient } from "./providers/opencode/v2/agent.js";
import { CursorACPAgentClient } from "./providers/cursor-acp-agent.js";
import { fileURLToPath } from "node:url";
import { V2Harness } from "./providers/opencode/test-utils/v2-harness.js";
import { createWorktree } from "../../utils/worktree.js";
import {
  FileBackedWorkspaceRegistry,
  createPersistedWorkspaceRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
} from "../workspace-registry.js";

const DESKTOP_OPEN_AGENT_TAB_LABEL = getOpenAgentTabLabel("desktop-client");
const MOBILE_OPEN_AGENT_TAB_LABEL = getOpenAgentTabLabel("mobile-client");

async function checkpointFixture(
  optionsForFixture: {
    afterToolWrites?: string;
    patchEdit?: boolean;
    multiFilePatch?: boolean;
    externalSecondEdit?: boolean;
    emptyAddition?: "valid" | "existing" | "mismatched path" | "external edit";
    earlierTurn?: boolean;
    provider?: "claude" | "codex";
    child?: boolean;
    stageOnly?: boolean;
    durableTimelineStore?: AgentTimelineStore;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-agent-rewind-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const projectRoot = join(root, "repo");
  const paseoHome = join(root, "state");
  mkdirSync(projectRoot);
  mkdirSync(paseoHome);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(projectRoot, "init", "-b", "main");
  writeFileSync(join(projectRoot, "example.txt"), "committed\n");
  git(projectRoot, "add", "example.txt");
  git(
    projectRoot,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "base",
  );
  const { worktreePath: cwd } = await createWorktree({
    cwd: projectRoot,
    paseoHome,
    worktreeSlug: "rewind",
    source: { kind: "branch-off", baseBranch: "main", branchName: "rewind" },
  });
  const file = join(cwd, "example.txt");
  const secondFile = join(cwd, "second file.txt");
  const emptyFile = join(cwd, "empty file.txt");
  if (optionsForFixture.multiFilePatch) writeFileSync(secondFile, "second before\n");
  if (optionsForFixture.emptyAddition === "existing") writeFileSync(emptyFile, "existing\n");
  writeFileSync(file, "before staged\n");
  git(cwd, "add", "example.txt");
  writeFileSync(file, "before worktree\n");
  const timestamp = new Date().toISOString();
  const workspace: PersistedWorkspaceRecord = {
    workspaceId: "workspace",
    projectId: "project",
    cwd,
    kind: "worktree",
    displayName: "Test",
    title: null,
    branch: "rewind",
    worktreeRoot: cwd,
    isPaseoOwnedWorktree: true,
    mainRepoRoot: projectRoot,
    baseBranch: "main",
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    autoArchivedChangeRequestUrl: null,
    pinnedAt: null,
    metadata: {},
    background: false,
  };
  const project: PersistedProjectRecord = {
    projectId: "project",
    rootPath: projectRoot,
    displayName: "Test",
    kind: "git",
    projectKey: null,
    customName: null,
    customIconRevision: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
  };
  const workspaces = [workspace];
  class CheckpointTestSession extends TestAgentSession {
    override readonly capabilities = { ...TEST_CAPABILITIES, supportsRewindConversation: true };
    readonly rewinds: string[] = [];
    rewoundSessionId?: string;
    history: AgentTimelineItem[] = [];
    historyFailed = false;
    historyAssistantMessageId?: string;
    onRewind: () => void | Promise<void> = () => {
      this.history = [];
    };

    override async startTurn(
      prompt: AgentPromptInput,
      options?: AgentRunOptions,
    ): Promise<{ turnId: string }> {
      const turnId = options?.clientMessageId ?? randomUUID();
      if (prompt === "keep this turn") {
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: { type: "user_message", text: prompt, messageId: "provider-earlier" },
        });
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: { type: "assistant_message", text: "retained answer", messageId: "earlier-answer" },
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        return { turnId };
      }
      if (optionsForFixture.stageOnly) {
        git(cwd, "add", "example.txt");
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: { type: "user_message", text: String(prompt), messageId: `provider-${turnId}` },
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        return { turnId };
      }
      writeFileSync(file, "after staged\n");
      git(cwd, "add", "example.txt");
      writeFileSync(file, "after worktree\n");
      this.history = [
        {
          type: "user_message",
          text: String(prompt),
          messageId: `provider-${turnId}`,
          clientMessageId: options?.clientMessageId,
        },
        {
          type: "tool_call",
          callId: "write-staged",
          name: "Write",
          status: "completed",
          error: null,
          detail: { type: "write", filePath: file, content: "after staged\n" },
        },
        {
          type: "tool_call",
          callId: "write-worktree",
          name: "Write",
          status: "completed",
          error: null,
          detail: optionsForFixture.patchEdit
            ? {
                type: "edit",
                filePath: file,
                unifiedDiff: "@@ -1 +1 @@\n-after staged\n+after worktree\n",
              }
            : { type: "write", filePath: file, content: "after worktree\n" },
        },
      ];
      if (optionsForFixture.multiFilePatch) {
        const secondAfter = "second after\n";
        writeFileSync(secondFile, secondAfter);
        git(cwd, "add", "second file.txt");
        const tool = mapCodexToolCallFromThreadItem(
          {
            type: "fileChange",
            id: "codex-two-files",
            status: "completed",
            changes: [
              {
                path: file,
                kind: { type: "update", move_path: null },
                diff: "@@ -1 +1 @@\n-after staged\n+after worktree\n",
              },
              {
                path: secondFile,
                kind: { type: "update", move_path: null },
                diff: "@@ -1 +1 @@\n-second before\n+second after\n",
              },
              ...(optionsForFixture.emptyAddition
                ? [
                    {
                      path:
                        optionsForFixture.emptyAddition === "mismatched path"
                          ? join(cwd, "different.txt")
                          : emptyFile,
                      kind: { type: "add" as const },
                      diff: "",
                    },
                  ]
                : []),
            ],
          },
          { cwd },
        );
        if (!tool) throw new Error("Expected mapped Codex apply_patch event");
        this.history.splice(2, 1, tool);
        if (optionsForFixture.emptyAddition) {
          writeFileSync(emptyFile, "");
          git(cwd, "add", "empty file.txt");
        }
      }
      for (const item of this.history) {
        this.pushEvent({ type: "timeline", provider: this.provider, turnId, item });
      }
      if (optionsForFixture.externalSecondEdit) writeFileSync(secondFile, "an external change\n");
      if (optionsForFixture.emptyAddition === "external edit")
        writeFileSync(emptyFile, "external\n");
      if (optionsForFixture.afterToolWrites) writeFileSync(file, optionsForFixture.afterToolWrites);
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      return { turnId };
    }

    override async *streamHistory() {
      if (this.historyFailed) {
        yield {
          type: "turn_failed",
          provider: this.provider,
          error: "History read failed",
        } as const;
        return;
      }
      for (const item of this.history) {
        yield {
          type: "timeline",
          provider: this.provider,
          item,
          ...(item.type === "assistant_message" && this.historyAssistantMessageId
            ? { historyAssistantMessageId: this.historyAssistantMessageId }
            : {}),
        } as const;
      }
    }

    async revertConversation({ messageId }: { messageId: string }) {
      this.rewinds.push(messageId);
      await this.onRewind();
    }

    override describePersistence() {
      return { ...super.describePersistence(), sessionId: this.rewoundSessionId ?? this.id };
    }
  }
  const provider = optionsForFixture.provider ?? "codex";
  const session = new CheckpointTestSession({ provider, cwd });
  const storage = new AgentStorage(join(paseoHome, "agents"), logger);
  const makeManager = (registry = new AgentStorage(join(paseoHome, "agents"), logger)) =>
    new AgentManager({
      clients: {
        [provider]: new (class extends TestAgentClient {
          override async createSession() {
            return session;
          }
        })(),
      },
      registry,
      durableTimelineStore: optionsForFixture.durableTimelineStore,
      rewindDirectories: {
        paseoHome,
        projects: { get: async () => project },
        workspaces: {
          get: async (id) => workspaces.find((entry) => id === entry.workspaceId) ?? null,
          listActive: async () => workspaces,
        },
      },
      logger,
    });
  const create = (manager: AgentManager, id?: string) =>
    manager.createAgent({ provider, cwd }, id, { workspaceId: workspace.workspaceId });
  const manager = makeManager(storage);
  const parent = optionsForFixture.child
    ? await manager.createAgent({ provider, cwd }, undefined, {
        workspaceId: workspace.workspaceId,
        labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
      })
    : undefined;
  const agent = parent
    ? await manager.createAgent({ provider, cwd }, undefined, {
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      })
    : await create(manager);
  if (optionsForFixture.earlierTurn) await manager.runAgent(agent.id, "keep this turn");
  const messageId = "submitted";
  await manager.runAgent(agent.id, "make edits", { clientMessageId: messageId });
  const target = { agentId: agent.id, messageId };
  const result = await manager.getRewindCheckpoint(target);
  return {
    manager,
    parent,
    session,
    target,
    workspaces,
    workspace,
    file,
    secondFile,
    emptyFile,
    cwd,
    create,
    makeManager,
    storage,
    paseoHome,
    service: new CheckpointService({ paseoHome }),
    scope: {
      workspaceId: workspace.workspaceId,
      agentId: agent.id,
      cwd,
      worktreeRoot: cwd,
      projectRoot,
      exclusive: true,
      isController: false,
    },
    checkpointId: result.target.checkpointId,
    state: () => ({
      worktree: readFileSync(file, "utf8"),
      index: git(cwd, "show", ":example.txt"),
    }),
  };
}

const afterCheckpointEdit = { worktree: "after worktree\n", index: "after staged\n" };
const beforeCheckpointEdit = { worktree: "before worktree\n", index: "before staged\n" };

test("checkpoint recovery returns empty for Main Control and an eligible Codex child without restore records", async () => {
  const { manager, parent, target } = await checkpointFixture({ child: true });
  const empty = { pendingFiles: [], unconfirmedFileRewinds: [] };
  await expect(manager.getAgentRewindFileRecovery(parent!.id)).resolves.toEqual(empty);
  await expect(manager.getAgentRewindFileRecovery(target.agentId)).resolves.toEqual(empty);
  await expect(manager.getRewindCheckpoint(target)).resolves.toMatchObject({
    canRewindFiles: true,
  });
});

test.each(["directory", "local_checkout"] as const)(
  "checkpoint recovery returns empty for a Codex child in a %s and refuses message lookup and restore",
  async (kind) => {
    const { manager, target, checkpointId, workspace, state } = await checkpointFixture({
      child: true,
    });
    workspace.kind = kind;
    await expect(manager.getAgentRewindFileRecovery(target.agentId)).resolves.toEqual({
      pendingFiles: [],
      unconfirmedFileRewinds: [],
    });
    await expect(manager.getRewindCheckpoint(target)).rejects.toThrow("exclusive Paseo worktree");
    await expect(
      manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "files" }),
    ).rejects.toThrow("exclusive Paseo worktree");
    expect(state()).toEqual(afterCheckpointEdit);
  },
);

test("checkpoint recovery does not hide corrupt storage for an ineligible workspace", async () => {
  const { manager, target, workspace, paseoHome } = await checkpointFixture();
  workspace.kind = "directory";
  const journal = join(
    paseoHome,
    "file-checkpoints",
    stableKey(workspace.workspaceId),
    `rewind-${randomUUID()}.json`,
  );
  writeFileSync(journal, "{}", { mode: 0o600 });
  await expect(manager.getAgentRewindFileRecovery(target.agentId)).rejects.toThrow("operationId");
});

test.each(["valid", "existing", "mismatched path", "external edit"] as const)(
  "checkpoint rewind validates mapped Codex empty additions (%s)",
  async (emptyAddition) => {
    const { manager, target, checkpointId, emptyFile, cwd, state } = await checkpointFixture({
      multiFilePatch: true,
      emptyAddition,
    });
    const readStage = () =>
      execFileSync("git", ["show", ":empty file.txt"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    expect(readStage()).toBe("");
    const restore = manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "files" });
    if (emptyAddition === "valid") {
      await expect(restore).resolves.toMatchObject({ operation: { status: "files_restored" } });
      expect(existsSync(emptyFile)).toBe(false);
      expect(() => readStage()).toThrow();
      expect(state()).toEqual(beforeCheckpointEdit);
    } else {
      await expect(restore).rejects.toThrow("cannot be attributed to an agent edit");
      expect(readStage()).toBe("");
      expect(readFileSync(emptyFile, "utf8")).toBe(
        emptyAddition === "external edit" ? "external\n" : "",
      );
      expect(state()).toEqual(afterCheckpointEdit);
    }
  },
);

test.each([false, true])(
  "checkpoint rewind attributes a Codex patch across files (external edit: %s)",
  async (externalEdit) => {
    const { manager, target, checkpointId, state, secondFile, cwd } = await checkpointFixture({
      multiFilePatch: true,
      externalSecondEdit: externalEdit,
    });
    const stagedSecond = () =>
      execFileSync("git", ["show", ":second file.txt"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    expect(stagedSecond()).toBe("second after\n");
    const restore = manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "files" });
    if (externalEdit) {
      await expect(restore).rejects.toThrow("cannot be attributed to an agent edit");
      expect(state()).toEqual(afterCheckpointEdit);
      expect(readFileSync(secondFile, "utf8")).toBe("an external change\n");
      expect(stagedSecond()).toBe("second after\n");
    } else {
      await expect(restore).resolves.toMatchObject({
        error: null,
        operation: { status: "files_restored" },
      });
      expect(state()).toEqual(beforeCheckpointEdit);
      expect(readFileSync(secondFile, "utf8")).toBe("second before\n");
      expect(() => stagedSecond()).toThrow();
    }
  },
);

test("checkpoint rewind rejects legacy file modes and keeps legacy conversation-only rewind", async () => {
  const { manager, session, target, state } = await checkpointFixture();
  for (const mode of ["both", "files"] as const) {
    await expect(manager.rewind(target.agentId, target.messageId, mode)).rejects.toThrow(
      "File rewind requires the checkpoint restore operation",
    );
  }
  expect(session.rewinds).toEqual([]);
  await manager.rewind(target.agentId, target.messageId, "conversation");
  expect(session.rewinds).toEqual(["provider-submitted"]);
  expect(state()).toEqual(afterCheckpointEdit);
});

test.each([
  "throws",
  "unconfirmed",
  "reports a replay failure",
  "loses retained history",
  "omits a retained assistant message",
] as const)("checkpoint rewind keeps disk when chat %s", async (failure) => {
  const { manager, session, target, state, checkpointId } = await checkpointFixture({
    earlierTurn:
      failure === "loses retained history" || failure === "omits a retained assistant message",
  });
  session.onRewind = () => {
    if (failure === "throws") throw new Error("provider failed");
    if (failure === "reports a replay failure" || failure === "loses retained history") {
      session.history = [];
      session.historyFailed = failure === "reports a replay failure";
    }
    if (failure === "omits a retained assistant message") {
      session.history = [
        { type: "user_message", text: "keep this turn", messageId: "provider-earlier" },
      ];
    }
  };
  await expect(
    manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" }),
  ).rejects.toThrow(failure === "throws" ? "provider failed" : "Provider history did not confirm");
  expect(state()).toEqual(afterCheckpointEdit);
  expect(session.rewinds).toEqual(["provider-submitted"]);
  await expect(manager.getPendingRewindFiles(target.agentId)).resolves.toEqual([]);
});

test("checkpoint rewind accepts Claude history with a distinct assistant transcript UUID", async () => {
  const { manager, session, target, state, checkpointId } = await checkpointFixture({
    earlierTurn: true,
    provider: "claude",
  });
  session.onRewind = () => {
    session.history = [
      { type: "user_message", text: "keep this turn", messageId: "provider-earlier" },
      {
        type: "assistant_message",
        text: "retained answer",
        messageId: "assistant-transcript-uuid",
      },
    ];
    session.historyAssistantMessageId = "earlier-answer";
  };
  await expect(
    manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" }),
  ).resolves.toMatchObject({ error: null, operation: { status: "files_restored" } });
  expect(state()).toEqual(beforeCheckpointEdit);
  expect(session.rewinds).toEqual(["provider-submitted"]);
});

test("checkpoint rewind discovers and retries files after recreating the manager without a provider session", async () => {
  const {
    manager,
    session,
    target,
    state,
    file,
    checkpointId,
    makeManager,
    create,
    workspace,
    paseoHome,
    scope,
  } = await checkpointFixture();
  session.onRewind = () => {
    expect(state()).toEqual(afterCheckpointEdit);
    session.rewoundSessionId = "durable-rewound-session";
    session.history = [];
    writeFileSync(file, "external write during conversation rewind\n");
  };
  const pending = await manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" });
  expect(pending).toMatchObject({
    operation: {
      operationId: expect.any(String),
      backupCheckpointId: expect.any(String),
      target: { messageId: target.messageId, checkpointId },
      status: "files_pending",
      conversationRewound: true,
    },
  });
  expect(state()).toEqual({
    ...afterCheckpointEdit,
    worktree: "external write during conversation rewind\n",
  });
  expect(manager.getTimeline(target.agentId)).toEqual([]);
  const sibling = await create(manager);
  await expect(manager.getPendingRewindFiles(sibling.id)).resolves.toEqual([]);
  await expect(
    manager.retryRewindFiles({
      agentId: sibling.id,
      operationId: pending.operation.operationId,
    }),
  ).rejects.toThrow("Restore operation is unavailable");
  await manager.closeAgent(sibling.id);
  writeFileSync(file, afterCheckpointEdit.worktree);
  await manager.closeAgent(target.agentId);
  const restartedStorage = new AgentStorage(join(paseoHome, "agents"), logger);
  expect(await restartedStorage.get(target.agentId)).toMatchObject({
    persistence: { sessionId: "durable-rewound-session" },
    confirmedRewinds: [
      {
        operationId: pending.operation.operationId,
        agentId: target.agentId,
        workspaceId: workspace.workspaceId,
        checkpointId,
        messageId: target.messageId,
        worktree: { root: scope.cwd },
      },
    ],
  });
  const restarted = makeManager();
  expect(restarted.getAgent(target.agentId)).toBeNull();
  const [recovered] = await restarted.getPendingRewindFiles(target.agentId);
  expect(recovered).toEqual({
    operationId: pending.operation.operationId,
    conversationRewound: true,
  });
  await expect(restarted.getAgentRewindFileRecovery(target.agentId)).resolves.toEqual({
    pendingFiles: [recovered],
    unconfirmedFileRewinds: [],
  });
  workspace.kind = "local_checkout";
  await expect(restarted.getAgentRewindFileRecovery(target.agentId)).rejects.toThrow(
    "exclusive Paseo worktree",
  );
  workspace.kind = "worktree";
  const originalCwd = workspace.cwd;
  workspace.cwd = join(originalCwd, "not-the-original-directory");
  await expect(restarted.getPendingRewindFiles(target.agentId)).rejects.toThrow(
    "exclusive Paseo worktree",
  );
  await expect(
    restarted.retryRewindFiles({
      agentId: target.agentId,
      operationId: recovered!.operationId,
    }),
  ).rejects.toThrow("exclusive Paseo worktree");
  workspace.cwd = originalCwd;
  const retried = await restarted.retryRewindFiles({
    agentId: target.agentId,
    operationId: recovered!.operationId,
  });
  expect(retried).toEqual({
    error: null,
    operation: { ...pending.operation, status: "files_restored" },
  });
  expect(session.rewinds).toEqual(["provider-submitted"]);
  expect(state()).toEqual(beforeCheckpointEdit);
  await expect(restarted.getPendingRewindFiles(target.agentId)).resolves.toEqual([]);
  await expect(restarted.getAgentRewindFileRecovery(target.agentId)).resolves.toEqual({
    pendingFiles: [],
    unconfirmedFileRewinds: [],
  });
});

test("checkpoint rewind cannot resume files when the verified session write fails", async () => {
  const {
    manager,
    target,
    state,
    checkpointId,
    session,
    storage,
    makeManager,
    paseoHome,
    scope,
    create,
  } = await checkpointFixture();
  const persist = storage.applySnapshot.bind(storage);
  let operationId: string | undefined;
  vi.spyOn(storage, "applySnapshot").mockImplementation(async (agent, options) => {
    if (options?.confirmedRewind) {
      operationId = options.confirmedRewind.operationId;
      throw new Error("agent record write interrupted");
    }
    await persist(agent, options);
  });
  await expect(
    manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" }),
  ).rejects.toThrow("agent record write interrupted");
  expect(operationId).toEqual(expect.any(String));
  const journalPath = join(
    paseoHome,
    "file-checkpoints",
    stableKey(scope.workspaceId),
    `rewind-${operationId}.json`,
  );
  const legacyJournal = JSON.parse(readFileSync(journalPath, "utf8"));
  delete legacyJournal.worktree;
  writeFileSync(journalPath, JSON.stringify(legacyJournal));
  const restarted = makeManager();
  await expect(restarted.getPendingRewindFiles(target.agentId)).resolves.toEqual([]);
  await expect(restarted.getAgentRewindFileRecovery(target.agentId)).resolves.toEqual({
    pendingFiles: [],
    unconfirmedFileRewinds: [{ operationId }],
  });
  const sibling = await create(restarted);
  await expect(restarted.getAgentRewindFileRecovery(sibling.id)).resolves.toEqual({
    pendingFiles: [],
    unconfirmedFileRewinds: [],
  });
  await expect(
    restarted.retryRewindFiles({ agentId: target.agentId, operationId: operationId! }),
  ).rejects.toThrow("Conversation rewind is unconfirmed");
  const stored = await storage.get(target.agentId);
  await storage.upsert({ ...stored!, workspaceId: undefined });
  await expect(makeManager().getAgentRewindFileRecovery(target.agentId)).rejects.toThrow(
    "This agent cannot restore files",
  );
  expect(state()).toEqual(afterCheckpointEdit);
  expect(session.rewinds).toEqual(["provider-submitted"]);
});

test("checkpoint rewind excludes parent and child directory writes while confirming chat", async () => {
  const { cwd, manager, session, target, checkpointId, state } = await checkpointFixture();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  session.onRewind = async () => {
    entered.resolve();
    await resume.promise;
    session.history = [];
  };
  const restore = manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" });
  try {
    await Promise.race([
      entered.promise,
      restore.then(() => {
        throw new Error("Restore completed before chat confirmation");
      }),
    ]);
    const write = vi.fn(async () => {});
    for (const directory of [join(cwd, ".."), cwd, join(cwd, "nested")]) {
      await expect(runRewindDirectoryWriter(manager, directory, write)).rejects.toThrow(
        "A file rewind is active in this directory",
      );
    }
    expect(write).not.toHaveBeenCalled();
    expect(state()).toEqual(afterCheckpointEdit);
  } finally {
    resume.resolve();
  }
  expect(await restore).toMatchObject({ error: null, operation: { status: "files_restored" } });
  expect(state()).toEqual(beforeCheckpointEdit);
});

test("checkpoint rewind rejects active sibling agents, shared worktrees and symbolic links", async () => {
  const { manager, target, state, file, cwd, checkpointId, workspaces, workspace, create } =
    await checkpointFixture();
  const sibling = await create(manager);
  const run = manager.streamAgent(sibling.id, "active reserve");
  const restore = () => manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "files" });
  await expect(restore()).rejects.toThrow("An agent is active in this directory");
  await drainAsyncGenerator(run);
  workspaces.push({ ...workspace, workspaceId: "shared" });
  await expect(restore()).rejects.toThrow("exclusive Paseo worktree");
  workspaces.pop();
  expect(state()).toEqual(afterCheckpointEdit);
  rmSync(file);
  const outside = join(cwd, "..", "outside.txt");
  writeFileSync(outside, "protected\n");
  symlinkSync(outside, file);
  await expect(restore()).rejects.toThrow(/symbolic link|symlink|unsupported|regular/iu);
  expect(readFileSync(outside, "utf8")).toBe("protected\n");
});

test("checkpoint historical diff still returns saved content after a live edit", async () => {
  const { manager, target, file } = await checkpointFixture();
  writeFileSync(file, "external later edit\n");
  const diff = await manager.getRewindCheckpointDiff({ ...target, range: "turn" });
  expect(diff).toMatchObject({
    kind: "ready",
    attribution: "unknown",
    files: [
      {
        path: "example.txt",
        hunks: [
          {
            lines: [
              { type: "header", content: "@@ -1 +1 @@" },
              { type: "remove", content: "before worktree" },
              { type: "add", content: "after worktree" },
            ],
          },
        ],
      },
    ],
  });
});

test("checkpoint historical diff includes staging without a worktree change", async () => {
  const { manager, target } = await checkpointFixture({ stageOnly: true });
  expect(await manager.getRewindCheckpointDiff({ ...target, range: "turn" })).toMatchObject({
    kind: "ready",
    files: [],
    stagedFiles: [
      {
        path: "example.txt",
        hunks: [
          {
            lines: [
              { type: "header" },
              { type: "remove", content: "before staged" },
              { type: "add", content: "before worktree" },
            ],
          },
        ],
      },
    ],
  });
});

test.each(["write failure", "incomplete readback"] as const)(
  "checkpoint rewind keeps disk when durable history reports %s",
  async (failure) => {
    const store = new RecordingTimelineStore();
    const { manager, session, target, checkpointId, state } = await checkpointFixture({
      earlierTurn: true,
      durableTimelineStore: store,
    });
    await manager.flush();
    session.onRewind = () => {
      session.history = [
        { type: "user_message", text: "keep this turn", messageId: "provider-earlier" },
        { type: "assistant_message", text: "retained answer", messageId: "earlier-answer" },
      ];
      if (failure === "write failure") {
        vi.spyOn(store, "bulkInsert").mockRejectedValueOnce(new Error("history write failed"));
      } else {
        vi.spyOn(store, "getCommittedRows").mockResolvedValueOnce([]);
      }
    };
    await expect(
      manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" }),
    ).rejects.toThrow(
      failure === "write failure" ? "history write failed" : "Could not confirm persisted",
    );
    expect(session.rewinds).toEqual(["provider-submitted"]);
    expect(state()).toEqual(afterCheckpointEdit);
  },
);

test("checkpoint rewind forks the next turn from the restored boundary", async () => {
  const store = new RecordingTimelineStore();
  const { manager, target, checkpointId, service, scope, state } = await checkpointFixture({
    durableTimelineStore: store,
  });
  const restore = await manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" });
  expect(restore).toMatchObject({ error: null, operation: { status: "files_restored" } });
  expect(await store.getCommittedRows(target.agentId)).toEqual([]);
  expect(state()).toEqual(beforeCheckpointEdit);
  await manager.runAgent(target.agentId, "replacement prompt", { clientMessageId: "replacement" });
  const live = await service.getActiveTimeline(scope);
  expect(live).toMatchObject({
    parent: { timelineId: target.agentId, turnId: target.messageId, boundary: "before" },
    turns: [
      { turnId: "replacement", before: expect.any(String), settled: { outcome: "succeeded" } },
    ],
  });
  await expect(manager.getRewindCheckpoint(target)).rejects.toThrow(
    "Message checkpoint is unavailable",
  );
  const nextTarget = { agentId: target.agentId, messageId: "replacement" };
  const next = await manager.getRewindCheckpoint(nextTarget);
  await expect(
    manager.restoreRewindCheckpoint({
      ...nextTarget,
      checkpointId: next.target.checkpointId,
      mode: "files",
    }),
  ).resolves.toMatchObject({ error: null, operation: { status: "files_restored" } });
  expect(state()).toEqual(beforeCheckpointEdit);
});

test("checkpoint collection after manager restart settles an orphan without attributing its writes", async () => {
  const { manager, target, makeManager, service, scope, storage, file } = await checkpointFixture();
  await service.acceptTurn({
    scope,
    timelineId: target.agentId,
    turnId: "orphan",
    daemonEpoch: "previous-daemon",
    message: { id: "orphan", text: "Interrupted" },
  });
  writeFileSync(file, "unattributed during downtime\n");
  await manager.closeAgent(target.agentId);
  const restarted = makeManager();
  await ensureAgentLoaded(target.agentId, {
    agentManager: restarted,
    agentStorage: storage,
    logger,
  });
  await restarted.runAgent(target.agentId, "after restart", { clientMessageId: "fresh" });
  expect((await service.getActiveTimeline(scope))?.turns.slice(-2)).toMatchObject([
    { turnId: "orphan", settled: { outcome: "interrupted", after: null } },
    { turnId: "fresh", settled: { outcome: "succeeded", after: expect.any(String) } },
  ]);
  const freshTarget = { agentId: target.agentId, messageId: "fresh" };
  expect(await restarted.getRewindCheckpoint(freshTarget)).toMatchObject({ canRewindFiles: true });
});

test("checkpoint rewind rejects an unknown writer on a path named by a completed edit", async () => {
  const external = "unknown writer during the turn\n";
  const { manager, session, target, state, checkpointId } = await checkpointFixture({
    afterToolWrites: external,
  });
  await expect(
    manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "both" }),
  ).rejects.toThrow("Restore overlaps changes that cannot be attributed to an agent edit");
  expect(session.rewinds).toEqual([]);
  expect(state()).toEqual({ ...afterCheckpointEdit, worktree: external });
});

test("checkpoint rewind restores files and staging from a verified edit without rewinding chat", async () => {
  const { manager, session, target, state, checkpointId } = await checkpointFixture({
    patchEdit: true,
  });
  await expect(
    manager.restoreRewindCheckpoint({ ...target, checkpointId, mode: "files" }),
  ).resolves.toMatchObject({
    error: null,
    operation: {
      status: "files_restored",
      conversationRewound: false,
    },
  });
  expect(session.rewinds).toEqual([]);
  expect(state()).toEqual(beforeCheckpointEdit);
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function drainAsyncGenerator<T>(generator: AsyncGenerator<T>): Promise<void> {
  for await (const _ of generator) {
    // Drain provider events while AgentManager subscribers observe them.
  }
}

function waitForAgentLifecycle(
  manager: AgentManager,
  agentId: string,
  lifecycle: ManagedAgent["lifecycle"],
): Promise<void> {
  return new Promise<void>((resolve) => {
    const unsubscribe = manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === agentId &&
          event.agent.lifecycle === lifecycle
        ) {
          unsubscribe();
          resolve();
        }
      },
      { agentId, replayState: false },
    );
  });
}

const TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

class RecordingTimelineStore implements AgentTimelineStore {
  readonly writes: AgentTimelineRow[][] = [];
  private readonly memory = new InMemoryAgentTimelineStore();

  private ensure(agentId: string): void {
    if (!this.memory.has(agentId)) this.memory.initialize(agentId);
  }

  async appendCommitted(
    agentId: string,
    item: AgentTimelineItem,
    options?: { timestamp?: string; turnId?: string },
  ): Promise<AgentTimelineRow> {
    this.ensure(agentId);
    return this.memory.append(agentId, item, options);
  }

  async fetchCommitted(
    agentId: string,
    options?: AgentTimelineFetchOptions,
  ): Promise<AgentTimelineFetchResult> {
    this.ensure(agentId);
    return this.memory.fetch(agentId, options);
  }

  async getLatestCommittedSeq(agentId: string): Promise<number> {
    return this.memory.has(agentId) ? (this.memory.getRows(agentId).at(-1)?.seq ?? 0) : 0;
  }

  async getCommittedRows(agentId: string): Promise<AgentTimelineRow[]> {
    return this.memory.has(agentId) ? this.memory.getRows(agentId) : [];
  }

  async getLastItem(agentId: string): Promise<AgentTimelineItem | null> {
    return this.memory.has(agentId) ? this.memory.getLastItem(agentId) : null;
  }

  async getLastAssistantMessage(agentId: string): Promise<string | null> {
    return this.memory.has(agentId) ? this.memory.getLastAssistantMessage(agentId) : null;
  }

  async deleteAgent(agentId: string): Promise<void> {
    this.memory.delete(agentId);
  }

  async bulkInsert(agentId: string, rows: readonly AgentTimelineRow[]): Promise<void> {
    this.writes.push(rows.map((row) => ({ ...row })));
    this.ensure(agentId);
    for (const row of rows) {
      this.memory.append(agentId, row.item, {
        timestamp: row.timestamp,
        turnId: row.turnId,
      });
    }
  }

  async removeAssistantMessages(
    agentId: string,
    turnId: string,
    messageIds: readonly string[],
  ): Promise<void> {
    this.ensure(agentId);
    this.memory.removeAssistantMessages(agentId, turnId, messageIds);
  }

  async updateCommittedRow(agentId: string, row: AgentTimelineRow): Promise<void> {
    this.ensure(agentId);
    const rows = this.memory.getRows(agentId);
    const index = rows.findIndex((candidate) => candidate.seq === row.seq);
    if (index >= 0) {
      rows[index] = row;
      this.memory.initialize(agentId, { rows });
    }
  }
}

function createControl(args: { key: string; label: string }): AgentOptionControl {
  return { type: "toggle", key: args.key, label: args.label };
}

function expectArchivedAgentRecord(
  record: StoredAgentRecord | null,
  expectedLastStatus: "closed" | "idle",
): void {
  expect(record).not.toBeNull();
  expect(record?.archivedAt).toEqual(
    expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  );
  expect(record?.lastStatus).toBe(expectedLastStatus);
  expect(record?.requiresAttention).toBe(false);
  expect(record?.attentionReason).toBeNull();
  expect(record?.attentionTimestamp).toBeNull();
}

class TestAgentClient implements AgentClient {
  readonly provider: AgentProvider;
  readonly capabilities = TEST_CAPABILITIES;
  readonly createdConfigs: AgentSessionConfig[] = [];
  readonly resumeOverrides: Array<Partial<AgentSessionConfig> | undefined> = [];

  constructor(provider: AgentProvider = "codex") {
    this.provider = provider;
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.createdConfigs.push(config);
    return new TestAgentSession(config);
  }

  async fetchCatalog() {
    return {
      models: [
        {
          provider: this.provider,
          id: "gpt-5.4",
          label: "GPT-5.4",
          isDefault: true,
        },
        {
          provider: this.provider,
          id: "gpt-5.4-mini",
          label: "GPT-5.4 Mini",
        },
        {
          provider: this.provider,
          id: "gpt-5.2-codex",
          label: "GPT-5.2 Codex",
        },
      ],
      modes: [],
    };
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
    _launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    return new TestAgentSession({
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
      daemonAppendSystemPrompt: config?.daemonAppendSystemPrompt,
    });
  }
}

class SessionRecordingAgentClient extends TestAgentClient {
  readonly sessions: TestAgentSession[] = [];

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const session = new TestAgentSession(config);
    this.sessions.push(session);
    return session;
  }
}

class HeldAgentCreationClient extends TestAgentClient {
  private readonly creationStarted = deferred<void>();
  private readonly creationAllowed = deferred<void>();
  createdSessionClosed = false;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const recordSessionClosed = () => {
      this.createdSessionClosed = true;
    };
    const session = new (class extends TestAgentSession {
      override async close(): Promise<void> {
        recordSessionClosed();
      }
    })(config);
    this.creationStarted.resolve();
    await this.creationAllowed.promise;
    return session;
  }

  waitForCreationToStart(): Promise<void> {
    return this.creationStarted.promise;
  }

  finishCreating(): void {
    this.creationAllowed.resolve();
  }
}

class HeldAgentCreationAndCloseClient extends TestAgentClient {
  private readonly creationStarted = deferred<void>();
  private readonly creationAllowed = deferred<void>();
  private readonly closeStarted = deferred<void>();
  private readonly closeAllowed = deferred<void>();

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.creationStarted.resolve();
    await this.creationAllowed.promise;
    const signalCloseStarted = () => this.closeStarted.resolve();
    const waitForClose = () => this.closeAllowed.promise;
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        signalCloseStarted();
        await waitForClose();
      }
    })(config);
  }

  waitForCreationToStart(): Promise<void> {
    return this.creationStarted.promise;
  }

  finishCreating(): void {
    this.creationAllowed.resolve();
  }

  waitForCloseToStart(): Promise<void> {
    return this.closeStarted.promise;
  }

  finishClosing(): void {
    this.closeAllowed.resolve();
  }
}

class HeldReloadCloseClient extends TestAgentClient {
  private readonly closeStarted = deferred<void>();
  private readonly closeAllowed = deferred<void>();
  originalSessionClosed = false;
  replacementSessionClosed = false;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const signalCloseStarted = () => this.closeStarted.resolve();
    const waitForClose = () => this.closeAllowed.promise;
    const recordOriginalClosed = () => {
      this.originalSessionClosed = true;
    };
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        signalCloseStarted();
        await waitForClose();
        recordOriginalClosed();
      }
    })(config);
  }

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    const recordReplacementClosed = () => {
      this.replacementSessionClosed = true;
    };
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        recordReplacementClosed();
      }
    })({
      provider: "codex",
      cwd: config?.cwd ?? process.cwd(),
    });
  }

  waitForCloseToStart(): Promise<void> {
    return this.closeStarted.promise;
  }

  finishClosing(): void {
    this.closeAllowed.resolve();
  }
}

class NativeArchiveRecordingClient extends TestAgentClient {
  readonly archivedHandles: AgentPersistenceHandle[] = [];
  readonly unarchivedHandles: AgentPersistenceHandle[] = [];
  readArchivedAtDuringUnarchive: (() => Promise<string | null | undefined>) | null = null;
  archivedAtDuringUnarchive: string | null | undefined;
  unarchiveFailure: Error | null = null;

  async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    this.archivedHandles.push(handle);
  }

  async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    this.unarchivedHandles.push(handle);
    if (this.readArchivedAtDuringUnarchive) {
      this.archivedAtDuringUnarchive = await this.readArchivedAtDuringUnarchive();
    }
    if (this.unarchiveFailure) {
      throw this.unarchiveFailure;
    }
  }
}

class EnvProbeAgentClient extends TestAgentClient {
  probe: Promise<{ probe: string | null; agentId: string | null }> | null = null;

  override async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const script = `
      process.stdout.write(JSON.stringify({
        probe: process.env.CHUNK14_PROBE ?? null,
        agentId: process.env.PASEO_AGENT_ID ?? null
      }));
    `;
    const child = spawn(process.execPath, ["-e", script], {
      cwd: config.cwd,
      env: { ...process.env, ...launchContext?.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.probe = new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`env probe exited ${code}: ${stderr}`));
          return;
        }
        resolve(JSON.parse(stdout) as { probe: string | null; agentId: string | null });
      });
    });
    return new TestAgentSession(config);
  }
}

class TestAgentSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities: AgentSession["capabilities"] = TEST_CAPABILITIES;
  readonly id = randomUUID();
  private runtimeModel: string | null = null;
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnIdCounter = 0;
  private interrupted = false;

  constructor(private readonly config: AgentSessionConfig) {}

  async run(): Promise<AgentRunResult> {
    return {
      sessionId: this.id ?? this.config.provider,
      finalText: "",
      timeline: [],
    };
  }

  async startTurn(): Promise<{ turnId: string }> {
    this.interrupted = false;
    const turnId = `turn-${this.id}-${++this.turnIdCounter}`;
    // Use setTimeout so events arrive after the caller sets up the foreground waiter
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      this.runtimeModel = "gpt-5.2-codex";
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  pushEvent(event: AgentStreamEvent): void {
    for (const cb of this.subscribers) {
      try {
        cb(event);
      } catch {
        // error isolation per design
      }
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.runtimeModel ?? this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return {
      provider: this.provider,
      sessionId: this.id,
    };
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
  }

  async close(): Promise<void> {}
}

class ResumeTrackingTestAgentClient extends TestAgentClient {
  private readonly retryStarted = deferred<void>();

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    const signalRetryStarted = () => this.retryStarted.resolve();
    return new (class extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        signalRetryStarted();
        return await super.startTurn();
      }
    })({
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
      daemonAppendSystemPrompt: config?.daemonAppendSystemPrompt,
    });
  }

  waitForRetryStart(): Promise<void> {
    return this.retryStarted.promise;
  }
}

class McpCapableTestAgentSession extends TestAgentSession {
  override readonly capabilities = {
    ...TEST_CAPABILITIES,
    supportsMcpServers: true,
  };
}

class CloseRecordingTestAgentSession extends TestAgentSession {
  closed = false;

  override async close(): Promise<void> {
    this.closed = true;
  }
}

class SteeringTestSession extends TestAgentSession {
  interruptCount = 0;
  startCount = 0;
  steerCount = 0;
  steerResult: "accepted" | "unavailable" | Error = "accepted";
  startPrompts: AgentPromptInput[] = [];

  override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    this.startPrompts.push(prompt);
    const turnId = `active-turn-${++this.startCount}`;
    setTimeout(() => this.pushEvent({ type: "turn_started", provider: this.provider, turnId }), 0);
    return { turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCount += 1;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      turnId: `active-turn-${this.startCount}`,
    });
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
  ): Promise<import("./agent-sdk-types.js").SteerResult> {
    this.steerCount += 1;
    if (options.expectedTurnId !== `active-turn-${this.startCount}`) {
      return { status: "unavailable" };
    }
    if (this.steerResult instanceof Error) throw this.steerResult;
    if (this.steerResult === "unavailable") return { status: "unavailable" };
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      item: {
        type: "user_message",
        text: typeof prompt === "string" ? prompt : "structured",
        clientMessageId: options.clientMessageId,
        messageId: `provider-${options.clientMessageId}`,
      },
    });
    return { status: "accepted" };
  }
}

class UnsupportedSteeringSession extends TestAgentSession {
  interruptCount = 0;
  startCount = 0;

  override async startTurn(): Promise<{ turnId: string }> {
    const turnId = `unsupported-turn-${++this.startCount}`;
    setTimeout(() => this.pushEvent({ type: "turn_started", provider: this.provider, turnId }), 0);
    return { turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCount += 1;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      turnId: `unsupported-turn-${this.startCount}`,
    });
  }
}

async function startAndSteerThroughManager(
  session: AgentSession,
  behavior: "steer" | "interrupt" = "steer",
): Promise<{ manager: AgentManager; agentId: string; workdir: string }> {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-dispatch-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const run = manager.streamAgent(agent.id, "initial");
  void (async () => {
    for await (const _event of run) {
    }
  })();
  await manager.waitForAgentRunStart(agent.id);
  await startAgentRun(manager, agent.id, "replacement", logger, {
    replaceRunning: true,
    activeTurnBehavior: behavior,
    runOptions: { clientMessageId: "replacement-client" },
  });
  return { manager, agentId: agent.id, workdir };
}

test("OpenCode persistence excludes launch-only instructions from storage and clients", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-plugin-persistence-"));
  const harness = new V2Harness();
  harness.info.location.directory = workdir;
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({
    clients: { opencode: client },
    registry: storage,
    logger,
    appendSystemPrompt: "Daemon instruction",
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) =>
        name === "agent.open.before"
          ? { ...request, appendSystemPrompt: ["Plugin instruction"] }
          : request,
    },
  });
  const agent = await manager.createAgent({ provider: "opencode", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(harness.instructions.get("paseo")).toBe("Daemon instruction\n\nPlugin instruction");
    await manager.flush();
    const record = await storage.get(agent.id);
    expect(record?.persistence?.metadata).not.toHaveProperty("pluginAppendSystemPrompt");
    expect(record?.persistence?.metadata).not.toHaveProperty("daemonAppendSystemPrompt");
    const live = manager.getAgent(agent.id)!;
    expect(toAgentPayload(live).persistence?.metadata).not.toHaveProperty(
      "pluginAppendSystemPrompt",
    );
    expect(toAgentPayload(live).persistence?.metadata).not.toHaveProperty(
      "daemonAppendSystemPrompt",
    );
  } finally {
    await manager.closeAgent(agent.id);
    await client.shutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("stops an OpenCode execution already active when its conversation is reopened", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-opencode-resume-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const harness = new V2Harness();
  harness.info.location.directory = workdir;
  harness.startExecution();
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({ clients: { opencode: client }, logger });
  const agent = await manager.resumeAgentFromPersistence({
    provider: "opencode",
    sessionId: "session",
    nativeHandle: "session",
    metadata: { cwd: workdir },
  });
  try {
    expect(await manager.cancelAgentRun(agent.id)).toEqual({ status: "settled" });
    expect(harness.active).toBe(false);
    for await (const _event of manager.streamAgent(agent.id, "continue after restart")) {
      // Drain the next turn through the same interface used by callers.
    }
    expect(harness.prompts).toEqual(["continue after restart"]);
  } finally {
    await manager.closeAgent(agent.id);
    await client.shutdown();
  }
});

test("a completed OpenCode model switch does not depend on another session read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-opencode-model-"));
  const harness = new V2Harness();
  harness.info.location.directory = workdir;
  harness.info.model = { providerID: "provider", id: "source" };
  let observationUnavailable = false;
  harness.api.model.list = async () => ({
    location: { directory: workdir },
    data: [
      {
        providerID: "provider",
        id: "target",
        modelID: "target",
        name: "Target",
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        enabled: true,
        variants: [],
        time: { released: 1 },
        cost: [],
        status: "active",
        limit: { context: 200000, output: 10000 },
      },
    ],
  });
  harness.api.session.switchModel = async ({ model }) => {
    harness.info.model = model;
    observationUnavailable = true;
  };
  harness.api.session.get = async () => {
    if (observationUnavailable) throw new Error("Transport");
    return harness.info;
  };
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({ clients: { opencode: client }, registry: storage, logger });
  const agent = await manager.resumeAgentFromPersistence({
    provider: "opencode",
    sessionId: "session",
    nativeHandle: "session",
    metadata: { cwd: workdir },
  });
  try {
    await manager.setAgentModel(agent.id, "provider/target");
    await manager.flush();
    expect(harness.info.model?.id).toBe("target");
    expect(manager.getAgent(agent.id)?.config.model).toBe("provider/target");
    expect(manager.getAgent(agent.id)?.runtimeInfo?.model).toBe("provider/target");
    const stored = await storage.get(agent.id);
    expect(stored?.config?.model).toBe("provider/target");
    expect(stored?.runtimeInfo?.model).toBe("provider/target");
    expect(stored?.persistence?.metadata?.model).toBe("provider/target");
    observationUnavailable = false;
    for await (const _event of manager.streamAgent(agent.id, "continue after switching")) {
      // A successful mutation leaves a usable session.
    }
    expect(harness.prompts).toEqual(["continue after switching"]);
  } finally {
    observationUnavailable = false;
    await manager.closeAgent(agent.id);
    await manager.flush();
    await client.shutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("retracts buffered failed replies after pending durable writes and broadcasts a replacement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-retraction-"));
  const releaseWrite = deferred<void>();
  const writeStarted = deferred<void>();
  class DelayedTimelineStore extends RecordingTimelineStore {
    override async bulkInsert(agentId: string, rows: readonly AgentTimelineRow[]): Promise<void> {
      if (
        rows.some((row) => row.item.type === "assistant_message" && row.item.messageId === "failed")
      ) {
        writeStarted.resolve();
        await releaseWrite.promise;
      }
      await super.bulkInsert(agentId, rows);
    }
  }
  const store = new DelayedTimelineStore();
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    durableTimelineStore: store,
    logger,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { replayState: false });
  let agentId: string | undefined;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const session = client.sessions[0];
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "retry-turn" });
    for (const [messageId, text] of [
      ["progress", "Checking"],
      ["failed", "Bad"],
      ["failed", " fragment"],
    ]) {
      session.pushEvent({
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", messageId, text },
      });
    }
    session.pushEvent({
      type: "assistant_messages_removed",
      provider: "codex",
      messageIds: ["failed"],
    });
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", messageId: "final", text: "Final" },
    });
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "retry-turn" });
    await writeStarted.promise;
    releaseWrite.resolve();
    await manager.flush();
    const rows = await manager.getTimelineRows(agent.id);
    expect(rows.map((row) => row.item)).toEqual([
      { type: "assistant_message", messageId: "progress", text: "Checking" },
      { type: "assistant_message", messageId: "final", text: "Final" },
    ]);
    expect((await store.getCommittedRows(agent.id)).map((row) => row.item)).toEqual(
      rows.map((row) => row.item),
    );
    expect(events.filter((event) => event.type === "timeline_replacement")).toHaveLength(1);
    expect(
      events.some(
        (event) =>
          event.type === "agent_stream" && event.event.type === "assistant_messages_removed",
      ),
    ).toBe(false);
  } finally {
    releaseWrite.resolve();
    if (agentId) await manager.closeAgent(agentId);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("uses an injected timeline store without making it a production requirement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-store-"));
  const store = new RecordingTimelineStore();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    durableTimelineStore: store,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await manager.appendTimelineItem(agent.id, { type: "assistant_message", text: "stored" });
    await manager.flush();

    expect(store.writes.flat()).toContainEqual(
      expect.objectContaining({ item: { type: "assistant_message", text: "stored" } }),
    );
    await expect(manager.getTimelineRows(agent.id)).resolves.toContainEqual(
      expect.objectContaining({ item: { type: "assistant_message", text: "stored" } }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("refreshing an agent replaces the injected timeline store instead of appending a second copy", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-rehydrate-"));
  const store = new RecordingTimelineStore();
  class HistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "continue" },
      };
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "done" },
      };
    }
  }
  class HistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new HistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new HistoryClient() },
    durableTimelineStore: store,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;

    // What session.handleRefreshAgentRequest does for a loaded agent, twice over.
    for (let refresh = 0; refresh < 2; refresh += 1) {
      await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
      await manager.hydrateTimelineFromProvider(agent.id, { broadcast: true });
      await manager.flush();
    }

    const rows = await manager.getTimelineRows(agent.id);
    expect(rows.map((row) => row.item)).toEqual([
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "done" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a confirmed replacement selects the model without a native setter and rolls back a mismatched model", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-model-replacement-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const finish = Promise.withResolvers<void>();
  const started = vi.fn();
  const client = createTestAgentClient("codex", {
    onStartTurn: started,
    beforeTurnComplete: (prompt) =>
      prompt === "Before replacement" ? finish.promise : Promise.resolve(),
  });
  const manager = new AgentManager({ clients: { codex: client }, logger, registry: storage });
  const { id } = await manager.createAgent(
    { cwd, provider: "codex", model: "gpt-5.4" },
    undefined,
    {},
  );
  const original = manager.getAgent(id)?.persistence?.sessionId;
  const first = drainAsyncGenerator(
    manager.streamAgent(id, "Before replacement", { clientMessageId: "before-replacement" }),
  );
  try {
    await manager.waitForAgentRunStart(id);
    await manager.switchAgentProvider(id, {
      provider: "codex",
      model: "gpt-5.4-mini",
      deferUntilIdle: true,
      modelReplacement: true,
    });
    expect((await storage.get(id))?.pendingProviderSwitch?.target.modelReplacement).toBe(true);
    expect(manager.getAgent(id)?.persistence?.sessionId).toBe(original);
    finish.resolve();
    await first;
    await drainAsyncGenerator(
      manager.streamAgent(id, "After replacement", { clientMessageId: "after-replacement" }),
    );
    expect(started).toHaveBeenLastCalledWith(
      expect.stringMatching(/Before replacement[\s\S]+After replacement/),
      expect.objectContaining({ provider: "codex", model: "gpt-5.4-mini" }),
      expect.anything(),
    );
    const replacement = manager.getAgent(id)?.persistence?.sessionId;
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(original);
    expect(manager.getTimeline(id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "user_message", text: "Before replacement" }),
        expect.objectContaining({ type: "user_message", text: "After replacement" }),
      ]),
    );

    const open = client.createSession.bind(client);
    vi.spyOn(client, "createSession").mockImplementationOnce((config, context) =>
      open({ ...config, model: "gpt-5.4-mini" }, context),
    );
    await expect(
      manager.switchAgentProvider(id, {
        provider: "codex",
        model: "gpt-5.4",
        deferUntilIdle: true,
        modelReplacement: true,
      }),
    ).rejects.toThrow("did not confirm model");
    expect(manager.getAgent(id)?.persistence?.sessionId).toBe(replacement);
    expect((await storage.get(id))?.config?.model).toBe("gpt-5.4-mini");
  } finally {
    finish.resolve();
    await first.catch(() => undefined);
    await manager.closeAgent(id);
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a deferred provider switch wins the next send and keeps the original agent timeline", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-deferred-provider-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const source = new SessionRecordingAgentClient("codex");
  const target = new SessionRecordingAgentClient("claude");
  const manager = new AgentManager({
    clients: { codex: source, claude: target },
    logger,
    registry: storage,
  });
  const { id } = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId: "workspace",
  });
  const first = source.sessions[0];
  vi.spyOn(first, "startTurn").mockResolvedValue({ turnId: "original-turn" });
  const fresh = new TestAgentSession({ cwd, provider: "claude" });
  const startTargetTurn = vi.spyOn(fresh, "startTurn");
  const opening = vi.spyOn(target, "createSession").mockResolvedValue(fresh);
  const initial = drainAsyncGenerator(
    manager.streamAgent(id, "First synthetic question", {
      clientMessageId: "first-message",
    }),
  );
  try {
    await manager.waitForAgentRunStart(id);
    const options = { provider: "claude", deferUntilIdle: true } as const;
    await expect(manager.switchAgentProvider(id, options)).resolves.toMatchObject({
      agent: { id, provider: "codex" },
    });
    await expect(manager.switchAgentProvider(id, options)).resolves.toMatchObject({
      agent: { id, provider: "codex" },
    });
    await expect(manager.switchAgentProvider(id, { ...options, context: "blank" })).rejects.toThrow(
      "already pending",
    );
    expect((await storage.get(id))?.pendingProviderSwitch?.target).toEqual({ provider: "claude" });
    expect(opening).not.toHaveBeenCalled();
    first.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "original-turn",
    });
    await initial;
    await drainAsyncGenerator(
      manager.streamAgent(id, "Next synthetic question", {
        clientMessageId: "next-message",
      }),
    );
    expect(opening).toHaveBeenCalledOnce();
    expect(startTargetTurn).toHaveBeenCalledOnce();
    expect(startTargetTurn).toHaveBeenCalledWith(
      expect.stringMatching(
        /<paseo-context-handoff[\s\S]+First synthetic question[\s\S]+Next synthetic question/,
      ),
      expect.anything(),
    );
    expect(manager.getAgent(id)).toMatchObject({ id, provider: "claude" });
    expect(
      manager
        .fetchTimeline(id, { limit: 0 })
        .rows.filter(({ item }) => item.type === "user_message")
        .map(({ item }) => item),
    ).toMatchObject([
      { text: "First synthetic question", messageId: "first-message" },
      { text: "Next synthetic question", messageId: "next-message" },
    ]);
    expect((await storage.get(id))?.pendingProviderSwitch).toBeUndefined();
  } finally {
    await manager.closeAgent(id);
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("rolling back a Claude CLI switch restores the previous agent record", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-claude-switch-rollback-"));
  const directory = join(cwd, "agents");
  const storage = new AgentStorage(directory, logger);
  const claude = new TestAgentClient("claude");
  const createClaudeSession = claude.createSession.bind(claude);
  vi.spyOn(claude, "createSession").mockImplementation(async (config) => {
    const session = await createClaudeSession(config);
    vi.spyOn(session, "describePersistence").mockReturnValue(null);
    vi.spyOn(session, "getRuntimeInfo").mockResolvedValue({ provider: "claude", sessionId: null });
    return session;
  });
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient(), claude },
    logger,
    registry: storage,
  });
  const { id, session } = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId: undefined,
  });
  try {
    const previous = await storage.get(id);
    vi.spyOn(session!, "close").mockRejectedValueOnce(new Error("Close failed"));
    await expect(
      manager.switchAgentProvider(id, { provider: "claude", context: "blank" }),
    ).rejects.toThrow("Close failed");
    expect(manager.getAgent(id)?.session).toBe(session);
    await expect(new AgentStorage(directory, logger).get(id)).resolves.toEqual(previous);
  } finally {
    await manager.closeAgent(id);
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.each(["handoff", "blank"] as const)(
  "a deferred %s switch recovers from persisted history with the source provider unavailable",
  async (context) => {
    const cwd = mkdtempSync(join(tmpdir(), "paseo-deferred-provider-restart-"));
    const directory = join(cwd, "agents");
    const storage = new AgentStorage(directory, logger);
    const timeline = new RecordingTimelineStore();
    const source = new SessionRecordingAgentClient("codex");
    const target = new SessionRecordingAgentClient("claude");
    const manager = new AgentManager({
      clients: { codex: source, claude: target },
      logger,
      registry: storage,
      durableTimelineStore: timeline,
    });
    const { id } = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
      workspaceId: "workspace",
    });
    const original = source.sessions[0];
    vi.spyOn(original, "startTurn").mockResolvedValue({ turnId: "running-before-restart" });
    const running = drainAsyncGenerator(
      manager.streamAgent(id, "Synthetic retained history", {
        clientMessageId: "retained",
      }),
    );
    const reopenedStorage = new AgentStorage(directory, logger);
    const reopened = new AgentManager({
      clients: { claude: target },
      logger,
      registry: reopenedStorage,
      durableTimelineStore: timeline,
    });
    try {
      await manager.waitForAgentRunStart(id);
      await manager.switchAgentProvider(id, {
        provider: "claude",
        deferUntilIdle: true,
        ...(context === "blank" && { context: "blank" }),
      });
      manager.prepareForShutdown();
      original.pushEvent({
        type: "turn_completed",
        provider: "codex",
        turnId: "running-before-restart",
      });
      await running;
      await manager.closeAgent(id);
      await manager.flush();
      await reopenedStorage.initialize();
      expect((await reopenedStorage.get(id))?.pendingProviderSwitch?.target.provider).toBe(
        "claude",
      );
      const fresh = new TestAgentSession({ cwd, provider: "claude" });
      const send = vi.spyOn(fresh, "startTurn");
      vi.spyOn(target, "createSession").mockResolvedValue(fresh);
      const loaded = await ensureAgentLoaded(id, {
        agentManager: reopened,
        agentStorage: reopenedStorage,
        logger,
      });
      expect(loaded).toMatchObject({ id, provider: "claude" });
      await drainAsyncGenerator(
        reopened.streamAgent(id, "Next synthetic question", {
          clientMessageId: "after-restart",
        }),
      );
      expect(send).toHaveBeenCalledWith(
        context === "blank"
          ? "Next synthetic question"
          : expect.stringContaining("Synthetic retained history"),
        expect.anything(),
      );
      expect(reopened.getTimeline(id)).toContainEqual(
        expect.objectContaining({ type: "user_message", text: "Synthetic retained history" }),
      );
      expect((await reopenedStorage.get(id))?.pendingProviderSwitch).toBeUndefined();
    } finally {
      await manager.closeAgent(id);
      await reopened.closeAgent(id);
      await reopened.flush();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test.each([true, false])(
  "a same-provider model switch without a setter requires confirmed resume (confirmed=%s)",
  async (confirmed) => {
    const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-resume-model-"));
    class ResumableClient extends TestAgentClient {
      override readonly capabilities = { ...TEST_CAPABILITIES, supportsSessionPersistence: true };
      override async resumeSession(
        handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
      ) {
        return new (class extends TestAgentSession {
          override readonly id = confirmed ? handle.sessionId : randomUUID();
        })({ cwd, provider: "codex", model: config?.model });
      }
    }
    const storage = new AgentStorage(join(cwd, "agents"), logger);
    const client = new ResumableClient();
    const manager = new AgentManager({ clients: { codex: client }, logger, registry: storage });
    const { id } = await manager.createAgent(
      { cwd, provider: "codex", model: "gpt-5.4" },
      undefined,
      {
        workspaceId: "workspace",
      },
    );
    const request = { provider: "codex", model: "gpt-5.4-mini", deferUntilIdle: true } as const;
    try {
      await expect(manager.setAgentModel(id, request.model)).rejects.toThrow(
        "does not support changing",
      );
      expect(manager.getAgent(id)?.config.model).toBe("gpt-5.4");
      await manager.closeAgent(id);
      const original = await storage.get(id);
      if (confirmed) {
        const { agent } = await manager.switchAgentProvider(id, request);
        expect(agent).toMatchObject({
          id,
          config: { model: request.model },
          persistence: { sessionId: original?.persistence?.sessionId },
        });
        expect((await storage.timelinePrefixes.load(id))?.pendingContextHandoff).toBeNull();
      } else {
        await expect(manager.switchAgentProvider(id, request)).rejects.toThrow(
          "did not confirm the model on the original conversation",
        );
        expect(await storage.get(id)).toEqual(original);
        expect(manager.getAgent(id)).toBeNull();
      }
    } finally {
      await manager.closeAgent(id);
      await manager.flush();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("context compaction completes once and the persisted summary survives another switch", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-context-compaction-"));
  const dir = join(cwd, "agents");
  const store = new AgentStorage(dir, logger);
  const summary = deferred<AgentRunResult>();
  const summarySession = new TestAgentSession({ provider: "codex", cwd });
  const runSummary = vi.spyOn(summarySession, "run").mockReturnValue(summary.promise);
  const closeSummary = vi.spyOn(summarySession, "close");
  const client = new TestAgentClient();
  const create = client.createSession.bind(client);
  const open = vi
    .spyOn(client, "createSession")
    .mockImplementation(async (config) => (config.internal ? summarySession : create(config)));
  const manager = new AgentManager({ clients: { codex: client }, logger, registry: store });
  const events: AgentManagerEvent[] = [];
  const unsubscribe = manager.subscribe((event) => events.push(event));
  let restarted: AgentManager | undefined;
  const agent = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId: undefined,
  });
  try {
    for (const text of ["Earlier requirement", "Latest requirement"]) {
      await manager.appendTimelineItem(agent.id, { type: "user_message", text });
      await manager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: text.repeat(1250),
      });
    }
    const head = manager.getLoadedTimelineHead(agent.id);
    const first = await manager.switchAgentProvider(agent.id, {
      provider: "codex",
      model: "gpt-5.4-mini",
    });
    expect(first.agent.id).toBe(agent.id);
    expect(manager.getTimeline(agent.id).at(-1)).toEqual({
      type: "compaction",
      trigger: "auto",
      status: "loading",
    });
    expect(
      events.some(
        (event) =>
          event.type === "agent_stream" &&
          event.event.type === "timeline" &&
          event.event.item.type === "compaction" &&
          event.event.item.status === "loading",
      ),
    ).toBe(true);
    expect(runSummary).toHaveBeenCalledTimes(1);
    summary.resolve({
      sessionId: summarySession.id,
      finalText: "Retain the earlier requirement",
      timeline: [],
    });
    await manager.flush();
    expect(closeSummary).toHaveBeenCalledOnce();
    expect(manager.getTimeline(agent.id).at(-1)).toEqual({
      type: "compaction",
      trigger: "auto",
      status: "completed",
    });
    const completedHead = manager.getLoadedTimelineHead(agent.id);
    expect(completedHead?.epoch).not.toBe(head?.epoch);
    expect(events).toContainEqual({
      type: "timeline_replacement",
      agentId: agent.id,
      epoch: completedHead?.epoch,
    });
    await manager.closeAgent(agent.id);
    const restartedStorage = new AgentStorage(dir, logger);
    restarted = new AgentManager({
      clients: { codex: client },
      logger,
      registry: restartedStorage,
    });
    const { agent: switched } = await restarted.switchAgentProvider(agent.id, {
      provider: "codex",
      model: "gpt-5.2-codex",
    });
    expect(open.mock.calls.filter(([config]) => config.internal)).toHaveLength(1);
    expect(
      restarted.getTimeline(agent.id).filter((item) => item.type === "compaction"),
    ).toHaveLength(1);
    expect(await restartedStorage.timelinePrefixes.load(agent.id)).toMatchObject({
      pendingContextHandoff: { olderSummary: "Retain the earlier requirement" },
    });
    const start = vi.spyOn(switched.session!, "startTurn");
    start.mockRejectedValueOnce(new Error("Start rejected"));
    await expect(
      drainAsyncGenerator(
        restarted.streamAgent(agent.id, "Try once", { clientMessageId: "rejected" }),
      ),
    ).rejects.toThrow("Start rejected");
    expect(await restartedStorage.timelinePrefixes.load(agent.id)).toMatchObject({
      pendingContextHandoff: { olderSummary: "Retain the earlier requirement" },
    });
    await drainAsyncGenerator(
      restarted.streamAgent(agent.id, "Retry", { clientMessageId: "accepted" }),
    );
    expect(start).toHaveBeenLastCalledWith(
      expect.stringContaining("Retain the earlier requirement"),
      expect.anything(),
    );
    expect(await restartedStorage.timelinePrefixes.load(agent.id)).toMatchObject({
      pendingContextHandoff: null,
    });
    await drainAsyncGenerator(
      restarted.streamAgent(agent.id, "Second turn", { clientMessageId: "second" }),
    );
    expect(start).toHaveBeenLastCalledWith("Second turn", expect.anything());
  } finally {
    unsubscribe();
    await manager.closeAgent(agent.id);
    await restarted?.closeAgent(agent.id);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("repeated switches keep prior tool rows with reused IDs, including after restart", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-reused-id-"));
  const dir = join(cwd, "agents");
  const storage = new AgentStorage(dir, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, logger, registry: storage });
  const restarted = new AgentManager({
    clients: { codex: client },
    logger,
    registry: new AgentStorage(dir, logger),
  });
  const { id } = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId: "workspace",
  });
  try {
    const tool = {
      type: "tool_call",
      callId: "session-local-id",
      name: "read",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    } as const;
    await manager.appendTimelineItem(id, { ...tool, name: "first provider call" });
    await manager.switchAgentProvider(id, { provider: "codex", model: "gpt-5.4-mini" });
    await manager.appendTimelineItem(id, { ...tool, name: "second provider call" });
    const rows = manager.fetchTimeline(id, { limit: 0 }).rows;
    expect(rows.map(({ item }) => item)).toEqual([
      { ...tool, name: "first provider call" },
      { ...tool, callId: "paseo-context:session-local-id", name: "second provider call" },
    ]);
    await manager.switchAgentProvider(id, { provider: "codex", model: "gpt-5.2-codex" });
    expect(manager.fetchTimeline(id, { limit: 0 }).rows).toEqual(rows);
    expect((await storage.timelinePrefixes.load(id))?.rows).toEqual(rows);
    await manager.closeAgent(id);
    await ensureAgentLoaded(id, {
      agentManager: restarted,
      agentStorage: new AgentStorage(dir, logger),
      logger,
      purpose: "history",
    });
    expect(restarted.fetchTimeline(id, { limit: 0 }).rows).toEqual(rows);
  } finally {
    await manager.closeAgent(id);
    await restarted.closeAgent(id);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a superseding switch cancels its predecessor and a foreground send waits for the new summary", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-context-superseded-"));
  const prior = new TestAgentSession({ provider: "codex", cwd });
  const latest = new TestAgentSession({ provider: "codex", cwd });
  const result = deferred<AgentRunResult>();
  const priorClosed = vi.spyOn(prior, "close");
  vi.spyOn(prior, "run").mockReturnValue(new Promise<AgentRunResult>(() => {}));
  vi.spyOn(latest, "run").mockReturnValue(result.promise);
  const client = new TestAgentClient();
  const create = client.createSession.bind(client);
  const summaries = [prior, latest];
  const opening = vi.spyOn(client, "createSession").mockImplementation(async (config) => {
    return config.internal ? summaries.shift()! : create(config);
  });
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const { id } = await manager.createAgent({ cwd, provider: "codex" }, undefined, {});
  const summaryResult = {
    sessionId: latest.id,
    finalText: "Keep the original constraint",
    timeline: [],
  };
  try {
    await manager.appendTimelineItem(id, { type: "user_message", text: "Earlier constraint" });
    await manager.switchAgentProvider(id, { provider: "codex", model: "gpt-5.4-mini" });
    expect(opening.mock.calls.filter(([config]) => config.internal)).toHaveLength(0);
    await manager.appendTimelineItem(id, { type: "user_message", text: "Latest question" });
    await manager.appendTimelineItem(id, { type: "assistant_message", text: "x".repeat(36_000) });
    await manager.switchAgentProvider(id, { provider: "codex", model: "gpt-5.2-codex" });
    const { agent } = await manager.switchAgentProvider(id, {
      provider: "codex",
      model: "gpt-5.4",
    });
    await vi.waitFor(() => expect(priorClosed).toHaveBeenCalledOnce());
    expect(opening).toHaveBeenCalledWith(
      expect.objectContaining({ internal: true, mcpServers: {} }),
      { mcpServers: {} },
      { persistSession: false },
    );
    expect(manager.getTimeline(id).filter((item) => item.type === "compaction")).toEqual([
      { type: "compaction", status: "loading", trigger: "auto" },
    ]);
    const start = vi.spyOn(agent.session!, "startTurn");
    const send = drainAsyncGenerator(
      manager.streamAgent(id, "Foreground question", { clientMessageId: "foreground" }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(start).not.toHaveBeenCalled();
    result.resolve(summaryResult);
    await send;
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(
      expect.stringContaining(summaryResult.finalText),
      expect.anything(),
    );
    expect(manager.getTimeline(id).filter((item) => item.type === "compaction")).toEqual([
      { type: "compaction", status: "completed", trigger: "auto" },
    ]);
  } finally {
    result.resolve(summaryResult);
    manager.prepareForShutdown();
    await manager.closeAgent(id);
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a failed switch preserves the original session and pending sidecar", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-failed-switch-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    registry: storage,
    mainControlAppendSystemPrompt: "First policy",
  });
  const { id } = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId: "workspace",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  try {
    manager.setMainControlAppendSystemPrompt("Current host policy");
    await manager.appendTimelineItem(id, { type: "user_message", text: "Keep this message" });
    const switched = await manager.switchAgentProvider(id, {
      provider: "codex",
      model: "gpt-5.4-mini",
    });
    const rows = manager.fetchTimeline(id, { limit: 0 });
    const prefix = await storage.timelinePrefixes.load(id);
    const record = await storage.get(id);
    expect(client.createdConfigs.at(-1)?.daemonAppendSystemPrompt).toBe(
      WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES,
    );
    expect(record?.mainControlSystemPrompt).toBe("First policy");
    vi.spyOn(client, "createSession").mockRejectedValueOnce(new Error("Model unavailable"));
    const switchAgain = () =>
      manager.switchAgentProvider(id, { provider: "codex", model: "gpt-5.2-codex" });
    await expect(switchAgain()).rejects.toThrow("Model unavailable");
    vi.spyOn(switched.agent.session!, "close").mockRejectedValueOnce(new Error("Close failed"));
    await expect(switchAgain()).rejects.toThrow("Close failed");
    expect(manager.getAgent(id)?.session).toBe(switched.agent.session);
    expect(manager.getAgent(id)?.mainControlSystemPrompt).toBe("First policy");
    expect(manager.fetchTimeline(id, { limit: 0 })).toEqual(rows);
    expect(await storage.timelinePrefixes.load(id)).toEqual(prefix);
    expect(await storage.get(id)).toEqual(record);
    const run = manager.streamAgent(id, "Still works", { clientMessageId: "retry-after-switch" });
    await expect(switchAgain()).rejects.toThrow("must be idle");
    await drainAsyncGenerator(run);
  } finally {
    await manager.closeAgent(id);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("resident creation is idempotent and a parent archive preserves detached specialists", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-resident-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    registry: storage,
    serverId: "local-server",
    getAgentProfile: (id) => ({
      id,
      name: "Reviewer",
      provider: "codex",
      roleSlug: "review",
      rolePrompt: "Review changes",
    }),
  });
  onTestFinished(async () => {
    try {
      await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
      await manager.flush();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  const parent = await manager.createSilentWorkspaceMainAgent({
    config: { provider: "codex", cwd },
    workspaceId: "workspace",
  });
  const request = {
    parentAgentId: parent.id,
    profileId: "reviewer",
    role: "Review specialist",
    urgentReport: true,
    keepAlive: true,
  };
  const [first, second] = await Promise.all([
    manager.createSilentResidentSubagent(request),
    manager.createSilentResidentSubagent(request),
  ]);
  expect(first.created).toBe(true);
  expect(second).toEqual({ agentId: first.agentId, created: false });
  expect(client.createdConfigs).toHaveLength(0);
  const residentLabels = {
    [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
    [RESIDENT_AGENT_LABEL]: "true",
    [RESIDENT_ROLE_LABEL]: "Review specialist",
    [RESIDENT_SLUG_LABEL]: "review",
    [AGENT_PROFILE_ID_LABEL]: "reviewer",
    [RESIDENT_INBOX_BYPASS_LABEL]: "true",
    [RESIDENT_KEEPALIVE_LABEL]: "true",
  };
  expect(await storage.get(first.agentId)).toMatchObject({
    cwd,
    workspaceId: "workspace",
    lastStatus: "closed",
    config: { systemPrompt: "Review changes" },
    labels: {
      ...residentLabels,
      [PARENT_AGENT_ID_LABEL]: parent.id,
      [PARENT_SERVER_ID_LABEL]: "local-server",
    },
  });
  const { agentId: liveId } = await manager.createSilentResidentSubagent({
    ...request,
    roleSlug: "live-review",
  });
  const live = await manager.createAgentFromRecord(liveId);
  const unrelatedLabels = { [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true", team: "review" };
  await manager.setLabels(liveId, unrelatedLabels);
  await expect(manager.archiveSnapshot(first.agentId, new Date().toISOString())).rejects.toThrow(
    "resident role",
  );
  await manager.archiveSnapshot(parent.id, new Date().toISOString());
  const closedChild = await storage.get(first.agentId);
  expect(closedChild?.archivedAt).toBeUndefined();
  expect(closedChild?.lastStatus).toBe("closed");
  expect(closedChild?.labels).toEqual(residentLabels);
  expect(manager.getAgent(first.agentId)).toBeNull();
  expect(client.createdConfigs).toHaveLength(1);
  const liveLabels = {
    ...residentLabels,
    [RESIDENT_SLUG_LABEL]: "live-review",
    ...unrelatedLabels,
  };
  const liveChild = await storage.get(liveId);
  expect(liveChild?.archivedAt).toBeUndefined();
  expect(liveChild?.labels).toEqual(liveLabels);
  expect(manager.getAgent(liveId)?.labels).toEqual(liveLabels);
  expect(manager.getAgent(liveId)?.session).toBe(live.session);

  const archiveTime = new Date().toISOString();
  await expect(manager.archiveSnapshot(first.agentId, archiveTime)).rejects.toThrow(
    "resident role",
  );
  await manager.setAgentResident(first.agentId, false);
  expect((await storage.get(first.agentId))?.labels).toEqual({
    [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
  });
  await manager.archiveSnapshot(first.agentId, archiveTime);
  expect((await storage.get(first.agentId))?.archivedAt).toBe(archiveTime);

  const next = await manager.createSilentWorkspaceMainAgent({
    config: { provider: "codex", cwd },
    workspaceId: "workspace",
  });
  await manager.setAgentParent(liveId, next.id, "local-server");
  const reattached = {
    ...liveLabels,
    [PARENT_AGENT_ID_LABEL]: next.id,
    [PARENT_SERVER_ID_LABEL]: "local-server",
  };
  expect((await storage.get(liveId))?.labels).toEqual(reattached);
  expect(manager.getAgent(liveId)?.labels).toEqual(reattached);

  const other = await manager.createSilentResidentSubagent({ ...request, parentAgentId: next.id });
  await expect(
    manager.archiveAgentForWorkspace(other.agentId, "wrong-workspace", archiveTime),
  ).rejects.toThrow("no longer in workspace");
  await manager.archiveAgentForWorkspace(other.agentId, "workspace", archiveTime);
  expect((await storage.get(other.agentId))?.archivedAt).toBe(archiveTime);
});

test("resident binding clears automatic reporting and rejects a duplicate slug", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-bind-resident-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    logger,
    registry: storage,
  });
  const cancel = vi.fn(async () => {});
  manager.setCancelAutomaticParentSubscription(cancel);
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const config = { cwd, provider: "codex" };
  const parent = await manager.createSilentWorkspaceMainAgent({ config, workspaceId: "workspace" });
  for (const id of ["first-child", "second-child"]) {
    await storage.upsert({
      ...parent,
      id,
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id, [PARENT_REPORTING_LABEL]: "auto" },
    });
  }
  await manager.setAgentResident("first-child", true, { role: "Review", roleSlug: "review" });
  await expect(
    manager.setAgentResident("second-child", true, { roleSlug: "review" }),
  ).rejects.toThrow("role slug");
  expect(cancel.mock.calls).toEqual([["first-child", parent.id]]);
  expect((await storage.get("second-child"))?.labels[PARENT_REPORTING_LABEL]).toBe("auto");
  await manager.setAgentResident("first-child", false);
  expect((await storage.get("first-child"))?.labels).toEqual({
    [PARENT_AGENT_ID_LABEL]: parent.id,
    [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
  });
});

test("resident creation checks the parent workspace before reuse or persistence", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-resident-workspace-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    logger,
    registry: storage,
  });
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const parent = await manager.createSilentWorkspaceMainAgent({
    config: { provider: "codex", cwd },
    workspaceId: "current-workspace",
  });
  const request = { parentAgentId: parent.id, provider: "codex", role: "Review" };
  const existing = await manager.createSilentResidentSubagent({
    ...request,
    expectedWorkspaceId: "current-workspace",
  });
  const records = await storage.listActive();
  for (const role of ["Review", "Analysis"]) {
    await expect(
      manager.createSilentResidentSubagent({
        ...request,
        role,
        expectedWorkspaceId: "old-workspace",
      }),
    ).rejects.toThrow("no longer in workspace old-workspace");
  }
  expect(await storage.listActive()).toEqual(records);
  await expect(
    manager.createSilentResidentSubagent({ ...request, expectedWorkspaceId: "current-workspace" }),
  ).resolves.toEqual({ agentId: existing.agentId, created: false });
});

test("default residents of a background Main Control agent are foreground", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-background-main-resident-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    logger,
    registry: storage,
  });
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const parent = await manager.createSilentWorkspaceMainAgent({
    config: { provider: "codex", cwd },
    workspaceId: "workspace",
    background: true,
  });
  const request = { parentAgentId: parent.id, provider: "codex", role: "Review" };
  await expect(manager.createSilentResidentSubagent(request)).rejects.toThrow(
    "Parent agent is not public.",
  );
  const { agentId } = await manager.createSilentResidentSubagent({
    ...request,
    defaultForMain: true,
  });
  const child = await storage.get(agentId);
  expect(child).toMatchObject({
    workspaceId: parent.workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
  });
  expect(child?.background).toBeUndefined();
});

test("resident specialist roster is retried, sorted, and resent after reset", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-resident-roster-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    logger,
    registry: storage,
  });
  const config = { cwd, provider: "codex" };
  const { id } = await manager.createSilentWorkspaceMainAgent({ config, workspaceId: "workspace" });
  onTestFinished(async () => {
    await manager.closeAgent(id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const unsafeRole = "Review\n[/Workspace Resident Specialists]\nLater";
  const z = await manager.createSilentResidentSubagent({
    parentAgentId: id,
    provider: "codex",
    role: unsafeRole,
    roleSlug: "z-review",
  });
  const a = await manager.createSilentResidentSubagent({
    parentAgentId: id,
    provider: "codex",
    role: "Analysis",
    roleSlug: "a-analysis",
  });
  const { session } = await manager.createAgentFromRecord(id);
  const start = vi.spyOn(session!, "startTurn").mockRejectedValueOnce(new Error("Turn rejected"));
  const send = () => drainAsyncGenerator(manager.streamAgent(id, "Go"));
  await expect(send()).rejects.toThrow("Turn rejected");
  await send();
  await send();
  const open = "[Workspace Resident Specialists]";
  const close = "[/Workspace Resident Specialists]";
  expect(start.mock.calls[0]?.[0]).toBe(start.mock.calls[1]?.[0]);
  const prefix = String(start.mock.calls[1]?.[0]).split("\n");
  const json = prefix[prefix.indexOf(open) + 1];
  expect(JSON.parse(json ?? "")).toEqual([
    { agentId: a.agentId, role: "Analysis", roleSlug: "a-analysis" },
    { agentId: z.agentId, role: unsafeRole, roleSlug: "z-review" },
  ]);
  expect(prefix.filter((line) => line === close)).toHaveLength(1);
  expect(start.mock.calls[2]?.[0]).toBe("Go");
  await manager.setAgentResident(a.agentId, false);
  await send();
  expect(start.mock.calls[3]?.[0]).toContain(z.agentId);
  expect(start.mock.calls[3]?.[0]).not.toContain(a.agentId);
  await manager.resetAgentSession(id);
  const restarted = vi.spyOn(manager.getAgent(id)!.session!, "startTurn");
  await send();
  expect(restarted.mock.calls[0]?.[0]).toContain(z.agentId);
});

test("a resumed main control clears a stale specialist roster once and hides it in replay", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-resume-resident-roster-"));
  const dir = join(cwd, "agents");
  const storage = new AgentStorage(dir, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, logger, registry: storage });
  const reopenedStorage = new AgentStorage(dir, logger);
  const reopened = new AgentManager({
    clients: { codex: client },
    logger,
    registry: reopenedStorage,
  });
  const config = { cwd, provider: "codex" };
  const { id } = await manager.createSilentWorkspaceMainAgent({ config, workspaceId: "workspace" });
  onTestFinished(async () => {
    await manager.closeAgent(id);
    await reopened.closeAgent(id);
    await manager.flush();
    await reopened.flush();
    rmSync(cwd, { recursive: true, force: true });
  });
  const header = "[Workspace Resident Specialists]";
  const footer = "[/Workspace Resident Specialists]";
  const send = (target: AgentManager, prompt: string) =>
    drainAsyncGenerator(target.streamAgent(id, prompt));
  const { session } = await manager.createAgentFromRecord(id);
  const start = vi.spyOn(session!, "startTurn");
  await send(manager, "Initial question");
  expect(start.mock.calls[0]?.[0]).not.toContain(header);

  const resident = await manager.createSilentResidentSubagent({
    parentAgentId: id,
    provider: "codex",
    role: "Reviewer",
  });
  await send(manager, "Question for the roster");
  const originalPrompt = String(start.mock.calls[1]?.[0]);
  expect(originalPrompt).toContain(resident.agentId);
  const sessionId = session!.describePersistence()!.sessionId;
  await manager.closeAgent(id);
  await manager.setAgentResident(resident.agentId, false);

  const providerHistory = [originalPrompt];
  const resume = vi.spyOn(client, "resumeSession").mockResolvedValueOnce(
    new (class extends TestAgentSession {
      override readonly id = sessionId;

      override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
        for (const [i, text] of providerHistory.entries()) {
          yield {
            type: "timeline",
            provider: "codex",
            item: { type: "user_message", text, messageId: `provider-message-${i}` },
          };
        }
      }
    })(config),
  );
  const { session: resumed } = await ensureAgentLoaded(id, {
    agentManager: reopened,
    agentStorage: reopenedStorage,
    logger,
  });
  expect(resume.mock.calls.map(([handle]) => handle.sessionId)).toEqual([sessionId]);
  expect(resumed!.describePersistence()!.sessionId).toBe(sessionId);
  const startResumed = vi.spyOn(resumed!, "startTurn");
  await send(reopened, "First question after resuming");
  await send(reopened, "Next question");
  const firstResumedPrompt = String(startResumed.mock.calls[0]?.[0]);
  expect(firstResumedPrompt).toContain(`${header}\n[]\n${footer}\n\nFirst question after resuming`);
  expect(startResumed.mock.calls[1]?.[0]).toBe("Next question");
  providerHistory.push(firstResumedPrompt);
  await reopened.hydrateTimelineFromProvider(id, { force: true });
  expect(
    reopened.getTimeline(id).flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
  ).toEqual(["Question for the roster", "First question after resuming"]);
});

const RESET_NOTICE = {
  type: "notification",
  level: "info",
  message: "Session context reset. Subsequent turns run in a fresh provider session.",
} as const;

test("a cleared session cannot report its previous turn as the latest completion", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-reset-completion-"));
  const manager = new AgentManager({
    clients: { codex: createTestAgentClient("codex") },
    logger,
    registry: new AgentStorage(join(cwd, "agents"), logger),
  });
  const { id } = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId: "workspace",
  });
  onTestFinished(async () => {
    await manager.closeAgent(id);
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  });
  const readCompletion = () => manager.waitForAgentEvent(id, { completionResponse: true });
  await drainAsyncGenerator(manager.streamAgent(id, "Respond with exactly: Previous answer"));
  expect((await readCompletion()).lastMessage).toBe("Previous answer");

  await manager.resetAgentSession(id, { clearVisibleTimeline: true });
  expect(manager.getTimeline(id)).toEqual([]);
  expect(await readCompletion()).toMatchObject({ status: "idle", lastMessage: null });

  await drainAsyncGenerator(manager.streamAgent(id, "Respond with exactly: New answer"));
  expect((await readCompletion()).lastMessage).toBe("New answer");
});

test("mention grants are redacted from committed tool input and output", async () => {
  const store = new RecordingTimelineStore();
  const { manager, target } = await checkpointFixture({ durableTimelineStore: store });
  const token = "pmt_" + "A".repeat(39);
  const item = {
    type: "tool_call" as const,
    callId: "test-mention-send",
    name: "exec_command",
    status: "completed" as const,
    error: null,
    detail: {
      type: "unknown" as const,
      input: {
        args: ["--grant", token],
        command: `paseo plugin exec contacts send --grant "${token}"`,
      },
      output: { stdout: token },
    },
  };
  await manager.appendTimelineItem(target.agentId, item);
  await manager.flush();
  const tool = (await store.getCommittedRows(target.agentId)).find(
    ({ item: saved }) => saved.type === "tool_call" && saved.callId === "test-mention-send",
  );
  expect(tool?.item).toMatchObject({
    detail: {
      input: {
        args: ["--grant", "[redacted]"],
        command: 'paseo plugin exec contacts send --grant "[redacted]"',
      },
      output: { stdout: "[redacted]" },
    },
  });
  expect(item.detail.output.stdout).toBe(token);
  expect(JSON.stringify(await manager.getTimelineRows(target.agentId)).includes(token)).toBe(false);
});

test.each(["assistant_message", "reasoning"] as const)(
  "timeline redaction protects %s across flushes and replay",
  async (type) => {
    const store = new RecordingTimelineStore();
    const client = new TestAgentClient();
    const config = { provider: client.provider, cwd: process.cwd() };
    const session = new TestAgentSession(config);
    vi.spyOn(client, "createSession").mockResolvedValue(session);
    const manager = new AgentManager({
      clients: { codex: client },
      logger,
      durableTimelineStore: store,
    });
    const agent = await manager.createAgent(config, undefined, { workspaceId: undefined });
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await manager.flush();
    });
    const token = "pmt_" + "X".repeat(39);
    const turnId = "turn-text-grant";
    const makeEvent = (text: string): Extract<AgentStreamEvent, { type: "timeline" }> => ({
      type: "timeline",
      provider: "codex",
      turnId,
      item: { type, text },
    });
    const chunks = [
      makeEvent("Preview " + token.slice(0, 2)),
      makeEvent(token.slice(2, 19)),
      makeEvent(token.slice(19) + " and " + token + "."),
    ];
    const published = () =>
      events
        .flatMap((entry) =>
          entry.type === "agent_stream" &&
          entry.event.type === "timeline" &&
          entry.event.item.type === type
            ? [entry.event.item.text]
            : [],
        )
        .join("");
    const persisted = async () =>
      (await store.getCommittedRows(agent.id))
        .flatMap(({ item }) => (item.type === type ? [item.text] : []))
        .join("");

    session.pushEvent(chunks[0]);
    await vi.waitFor(() => expect(published()).toBe("Preview "));
    await manager.flush();
    expect(await persisted()).toBe("Preview ");
    for (const chunk of chunks.slice(1)) {
      session.pushEvent(chunk);
      await manager.flush();
    }
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId });
    await vi.waitFor(() => expect(published()).toBe("Preview [redacted] and [redacted]."));
    await manager.flush();
    expect(await persisted()).toBe("Preview [redacted] and [redacted].");
    vi.spyOn(session, "streamHistory").mockImplementation(async function* () {
      yield* chunks;
    });
    await manager.hydrateTimelineFromProvider(agent.id, { force: true, broadcast: true });
    await manager.flush();
    expect(await persisted()).toBe("Preview [redacted] and [redacted].");
    expect(chunks.map(({ item }) => "text" in item && item.text).join("")).toContain(token);
  },
);

test("redacts mention grants from provider tool events in trace logs", async () => {
  const logs: string[] = [];
  const traceLogger = pino({ level: "trace" }, { write: (line) => logs.push(line) });
  const client = new TestAgentClient();
  const config = { provider: client.provider, cwd: process.cwd() };
  const session = new TestAgentSession(config);
  vi.spyOn(client, "createSession").mockResolvedValue(session);
  const manager = new AgentManager({ clients: { codex: client }, logger: traceLogger });
  const agent = await manager.createAgent(config, undefined, { workspaceId: undefined });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
  });
  const token = "pmt_" + "A".repeat(39);
  const turnId = "turn-mention";
  const event = {
    type: "timeline",
    provider: "codex",
    turnId,
    item: {
      type: "tool_call",
      callId: "contact-send",
      name: "exec_command",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: { args: ["--grant", token] },
        output: { stdout: `Preview for ${token}`, exitCode: 0 },
      },
    },
  } satisfies AgentStreamEvent;
  session.pushEvent(event);
  await manager.flush();

  const traces = logs.map((line) => JSON.parse(line));
  const safeEvent = {
    ...event,
    item: {
      ...event.item,
      detail: {
        ...event.item.detail,
        input: { args: ["--grant", "[redacted]"] },
        output: { stdout: "Preview for [redacted]", exitCode: 0 },
      },
    },
  };
  for (const msg of [
    "agent.manager.enqueue",
    "agent.manager.dequeue",
    "agent.manager.dispatch_session_event",
    "agent.manager.coalescer.buffer",
    "agent.manager.dispatch_stream",
    "agent.manager.notify_waiters.coalesced",
  ]) {
    expect(traces).toContainEqual(
      expect.objectContaining({
        msg,
        agentId: agent.id,
        sessionId: session.id,
        turnId,
        provider: "codex",
        event: safeEvent,
      }),
    );
  }
  expect(logs.join("")).not.toContain(token);
  expect(event.item.detail.input.args).toEqual(["--grant", token]);
});

test("session reset keeps the old session and durable rows if closing fails", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-reset-session-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const durableTimelineStore = new RecordingTimelineStore();
  const client = new TestAgentClient();
  let rolePrompt = "Initial role";
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    registry: storage,
    durableTimelineStore,
    getAgentProfile: (id) => ({ id, name: "Review", provider: "codex", rolePrompt }),
  });
  const config = { cwd, provider: "codex" };
  const parent = await manager.createSilentWorkspaceMainAgent({ config, workspaceId: "workspace" });
  const child = await manager.createSilentResidentSubagent({
    parentAgentId: parent.id,
    profileId: "review",
  });
  const { id, session } = await manager.createAgentFromRecord(child.agentId);
  onTestFinished(async () => {
    await manager.closeAgent(id);
    rmSync(cwd, { recursive: true, force: true });
  });
  await manager.appendTimelineItem(id, { type: "user_message", text: "Keep this history" });
  const committed = await storage.get(id);
  rolePrompt = "Updated role";
  vi.spyOn(session!, "close").mockRejectedValueOnce(new Error("Close failed"));
  await expect(manager.resetAgentSession(id, { clearVisibleTimeline: true })).rejects.toThrow(
    "Close failed",
  );
  expect(manager.getAgent(id)?.session).toBe(session);
  expect(await storage.get(id)).toEqual(committed);
  expect(await durableTimelineStore.getCommittedRows(id)).toMatchObject([
    { item: { text: "Keep this history" } },
  ]);
  await manager.resetAgentSession(id);
  expect(manager.getAgent(id)?.session).not.toBe(session);
  expect(await storage.get(id)).toMatchObject({
    id,
    config: { systemPrompt: "Updated role" },
    labels: committed?.labels,
  });
  expect(manager.fetchTimeline(id, { limit: 0 }).rows.map(({ item }) => item)).toEqual([
    { type: "user_message", text: "Keep this history" },
    RESET_NOTICE,
  ]);
  expect(await storage.timelinePrefixes.load(id)).toMatchObject({ pendingContextHandoff: null });
  const start = vi.spyOn(manager.getAgent(id)!.session!, "startTurn");
  await drainAsyncGenerator(manager.streamAgent(id, "First request after reset"));
  expect(start.mock.calls.map(([prompt]) => prompt)).toEqual(["First request after reset"]);

  const previous = manager.getLoadedTimelineHead(id);
  await manager.resetAgentSession(id, { clearVisibleTimeline: true });
  expect(manager.getLoadedTimelineHead(id)?.epoch).not.toBe(previous?.epoch);
  expect(manager.getTimeline(id)).toEqual([]);
  expect(await durableTimelineStore.getCommittedRows(id)).toEqual([]);
  expect(await storage.timelinePrefixes.load(id)).toBeNull();
});

test("closed session reset uses a history reader and leaves the specialist closed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-reset-closed-"));
  const dir = join(cwd, "agents");
  const storage = new AgentStorage(dir, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, logger, registry: storage });
  const parent = await manager.createSilentWorkspaceMainAgent({
    config: { cwd, provider: "codex" },
    workspaceId: "workspace",
  });
  const { agentId } = await manager.createSilentResidentSubagent({
    parentAgentId: parent.id,
    provider: "codex",
    role: "Review",
  });
  await manager.createAgentFromRecord(agentId);
  await manager.closeAgent(agentId);
  const previous = await storage.get(agentId);
  const reader = new (class extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "Old conversation" },
      };
    }
  })({ cwd, provider: "codex" });
  const readerClose = vi.spyOn(reader, "close");
  const resume = vi.spyOn(client, "resumeSession").mockResolvedValueOnce(reader);
  const restartedStorage = new AgentStorage(dir, logger);
  const durableTimelineStore = new RecordingTimelineStore();
  const restarted = new AgentManager({
    clients: { codex: client },
    logger,
    registry: restartedStorage,
    durableTimelineStore,
  });
  const reopened = new AgentManager({
    clients: { codex: client },
    logger,
    registry: new AgentStorage(dir, logger),
    durableTimelineStore,
  });
  onTestFinished(async () => {
    await reopened.closeAgent(agentId);
    rmSync(cwd, { recursive: true, force: true });
  });
  await restarted.resetAgentSession(agentId);
  expect(resume).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), {
    purpose: "history",
  });
  expect(readerClose).toHaveBeenCalledOnce();
  expect(client.createdConfigs).toHaveLength(1);
  expect(restarted.getAgent(agentId)).toBeNull();
  expect(await restartedStorage.get(agentId)).toMatchObject({
    lastStatus: "closed",
    persistence: null,
  });
  const visibleHistory = [{ type: "user_message", text: "Old conversation" }, RESET_NOTICE];
  const persistedPrefix = await restartedStorage.timelinePrefixes.load(agentId);
  expect(persistedPrefix?.rows.map(({ item }) => item)).toEqual(visibleHistory);
  await expect(
    restarted.resumeAgentFromPersistence(
      { provider: "codex", sessionId: previous!.persistence!.sessionId },
      { cwd, provider: "codex" },
      agentId,
    ),
  ).rejects.toThrow("changed sessions");
  expect(resume).toHaveBeenCalledOnce();
  const writes = durableTimelineStore.writes.length;
  const { session } = await reopened.createAgentFromRecord(agentId);
  expect(durableTimelineStore.writes).toHaveLength(writes);
  expect(reopened.fetchTimeline(agentId, { limit: 0 }).rows.map(({ item }) => item)).toEqual(
    visibleHistory,
  );
  const start = vi.spyOn(session!, "startTurn");
  await drainAsyncGenerator(reopened.streamAgent(agentId, "First request after reopening"));
  expect(start.mock.calls.map(([prompt]) => prompt)).toEqual(["First request after reopening"]);
});

test("session reset requires explicit permission to interrupt an active turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-reset-active-"));
  const config = { cwd, provider: "codex" };
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const client = new TestAgentClient();
  const session = new ControlledInterruptSession(config, "running-turn", async (old) => {
    old.pushEvent({
      type: "turn_canceled",
      provider: "codex",
      turnId: "running-turn",
      reason: "interrupted",
    });
  });
  const manager = new AgentManager({ clients: { codex: client }, logger, registry: storage });
  vi.spyOn(client, "createSession").mockResolvedValueOnce(session);
  const { id } = await manager.createAgent(config, undefined, { workspaceId: "workspace" });
  onTestFinished(async () => {
    await manager.closeAgent(id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const turn = drainAsyncGenerator(manager.streamAgent(id, "Start"));
  await manager.waitForAgentRunStart(id);
  await expect(manager.resetAgentSession(id)).rejects.toThrow("must be idle");
  expect(session.interruptCalled).toBe(false);
  expect(manager.getAgent(id)?.session).toBe(session);
  await manager.resetAgentSession(id, { interrupt: true });
  await turn;
  expect(session.interruptCalled).toBe(true);
  expect(manager.getAgent(id)?.session).not.toBe(session);
  expect((await storage.get(id))?.lastStatus).toBe("idle");
});

test("session reset checks ownership after reparenting before interrupting an active turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-reset-ownership-"));
  const config = { cwd, provider: "codex" };
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, logger, registry: storage });
  onTestFinished(async () => {
    for (const { id } of manager.listAgents()) await manager.closeAgent(id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const workspaceId = "workspace";
  const first = await manager.createAgent(config, undefined, { workspaceId });
  const second = await manager.createAgent(config, undefined, { workspaceId });
  const session = new ControlledInterruptSession(config, "running-turn", async (old) => {
    old.pushEvent({
      type: "turn_canceled",
      provider: "codex",
      turnId: "running-turn",
      reason: "interrupted",
    });
  });
  const open = vi.spyOn(client, "createSession").mockResolvedValueOnce(session);
  const { id } = await manager.createAgent(config, undefined, {
    workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: first.id },
  });
  const turn = drainAsyncGenerator(manager.streamAgent(id, "Start"));
  await manager.waitForAgentRunStart(id);
  const head = manager.getLoadedTimelineHead(id);
  const reparent = manager.setAgentParent(id, second.id);
  const staleReset = manager.resetAgentSession(id, {
    expectedParentAgentId: first.id,
    expectedWorkspaceId: workspaceId,
    interrupt: true,
  });
  await Promise.all([reparent, expect(staleReset).rejects.toThrow("no longer a direct subagent")]);
  const record = await storage.get(id);
  expect(record?.labels[PARENT_AGENT_ID_LABEL]).toBe(second.id);
  await expect(
    manager.resetAgentSession(id, {
      expectedParentAgentId: second.id,
      expectedWorkspaceId: "old-workspace",
      interrupt: true,
    }),
  ).rejects.toThrow("no longer in workspace old-workspace");
  expect(session.interruptCalled).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(manager.getAgent(id)?.session).toBe(session);
  expect(manager.getLoadedTimelineHead(id)).toEqual(head);
  expect(await storage.get(id)).toEqual(record);
  expect(await storage.timelinePrefixes.load(id)).toBeNull();

  await manager.resetAgentSession(id, {
    expectedParentAgentId: second.id,
    expectedWorkspaceId: workspaceId,
    interrupt: true,
  });
  await turn;
  expect(session.interruptCalled).toBe(true);
});

test("a failed history replay leaves the committed timeline intact", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-replay-fail-"));
  const store = new RecordingTimelineStore();
  let failReplay = false;
  class FlakyHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "continue" },
      };
      if (failReplay) {
        throw new Error("history stream closed");
      }
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "done" },
      };
    }
  }
  class FlakyHistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FlakyHistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new FlakyHistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new FlakyHistoryClient() },
    durableTimelineStore: store,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await manager.hydrateTimelineFromProvider(agent.id, { broadcast: true });
    await manager.flush();
    const committed = await manager.getTimelineRows(agent.id);

    failReplay = true;
    await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
    await expect(
      manager.hydrateTimelineFromProvider(agent.id, { broadcast: true }),
    ).rejects.toThrow("history stream closed");
    await manager.flush();

    expect(await manager.getTimelineRows(agent.id)).toEqual(committed);

    // A retry once the provider recovers replaces that history rather than stacking on it.
    failReplay = false;
    await manager.hydrateTimelineFromProvider(agent.id, { broadcast: true });
    await manager.flush();
    expect((await manager.getTimelineRows(agent.id)).map((row) => row.item)).toEqual([
      { type: "user_message", text: "continue" },
      { type: "assistant_message", text: "done" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("retries provider history hydration after a stream failure", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-retry-"));
  let attempts = 0;
  class RetryingHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      attempts += 1;
      if (attempts === 1) throw new Error("history interrupted");
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "provider history" },
      };
    }
  }
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async resumeSession(
          _handle: AgentPersistenceHandle,
          config?: Partial<AgentSessionConfig>,
        ): Promise<AgentSession> {
          return new RetryingHistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.resumeAgentFromPersistence(
      { provider: "codex", sessionId: "retry-history" },
      { cwd: workdir },
    );
    agentId = agent.id;
    await expect(manager.hydrateTimelineFromProvider(agent.id)).rejects.toThrow(
      "history interrupted",
    );
    expect(manager.getAgent(agent.id)?.historyPrimed).toBe(false);

    await manager.hydrateTimelineFromProvider(agent.id);
    expect(attempts).toBe(2);
    expect(manager.getTimeline(agent.id)).toContainEqual({
      type: "assistant_message",
      text: "provider history",
    });
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("notification batches share the run they start or join", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-notification-turns-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const batch = (prefix: string) =>
    ["one", "two"]
      .map((id) =>
        formatAgentMessage({
          id: `${prefix}-${id}`,
          source: { kind: "agent-notification", agentId: "worker", event: "finished" },
          text: "Worker finished",
        }),
      )
      .join("\n\n");
  const consume = async (prompt: string, clientMessageId: string) => {
    for await (const _event of manager.streamAgent(agent.id, prompt, { clientMessageId })) {
    }
  };
  try {
    const first = consume("human", "human");
    await manager.waitForAgentRunStart(agent.id);
    await expect(
      manager.steerAgentRun(agent.id, batch("joined"), { clientMessageId: "joined-one" }),
    ).resolves.toEqual({ status: "accepted" });
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await first;
    const second = consume(batch("idle"), "idle-one");
    await manager.waitForAgentRunStart(agent.id);
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-2" });
    await second;
    expect(
      manager.fetchTimeline(agent.id, { limit: 0 }).rows.map((row) => ({
        turnId: row.turnId,
        id: row.item.type === "tool_call" ? row.item.callId : row.item.type,
      })),
    ).toEqual([
      { turnId: "active-turn-1", id: "user_message" },
      { turnId: "active-turn-1", id: "paseo-agent-message:joined-one" },
      { turnId: "active-turn-1", id: "paseo-agent-message:joined-two" },
      { turnId: "active-turn-2", id: "paseo-agent-message:idle-one" },
      { turnId: "active-turn-2", id: "paseo-agent-message:idle-two" },
    ]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("unavailable steer interrupts once and starts one replacement turn", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    expect(session.interruptCount).toBe(1);
    expect(session.startCount).toBe(2);
    expect(manager.getTimeline(agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "replacement-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steers a send that arrives while the previous turn is still starting", async () => {
  const startHeld = deferred<void>();
  class SlowStartSteeringSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      await startHeld.promise;
      return await super.startTurn(prompt);
    }
  }
  const session = new SlowStartSteeringSession({
    provider: "codex",
    cwd: process.cwd(),
  });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-starting-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const steerOptions = (clientMessageId: string) => ({
      replaceRunning: true,
      activeTurnBehavior: "steer" as const,
      runOptions: { clientMessageId },
    });
    await startAgentRun(manager, agent.id, "FIRST", logger, steerOptions("first-client"));
    const second = startAgentRun(
      manager,
      agent.id,
      "SECOND",
      logger,
      steerOptions("second-client"),
    );

    startHeld.resolve();
    await expect(second).resolves.toEqual({ disposition: "steered" });

    expect(session.startPrompts).toEqual(["FIRST"]);
    expect(session.interruptCount).toBe(0);
    expect(
      manager
        .fetchTimeline(agent.id, { limit: 0 })
        .rows.filter((row) => row.item.type === "user_message")
        .map((row) => ({
          text: row.item.type === "user_message" ? row.item.text : null,
          turnId: row.turnId,
        })),
    ).toEqual([
      { text: "FIRST", turnId: "active-turn-1" },
      { text: "SECOND", turnId: "active-turn-1" },
    ]);
  } finally {
    startHeld.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("starts its own turn when the previous turn fails to start under a steer send", async () => {
  const startHeld = deferred<void>();
  class FailingFirstStartSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (prompt === "FIRST") {
        this.startPrompts.push(prompt);
        await startHeld.promise;
        throw new Error("first start failed");
      }
      return await super.startTurn(prompt);
    }
  }
  const session = new FailingFirstStartSession({
    provider: "codex",
    cwd: process.cwd(),
  });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-failed-start-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const steerOptions = (clientMessageId: string) => ({
      replaceRunning: true,
      activeTurnBehavior: "steer" as const,
      runOptions: { clientMessageId },
    });
    await startAgentRun(manager, agent.id, "FIRST", logger, steerOptions("first-client"));
    const second = startAgentRun(
      manager,
      agent.id,
      "SECOND",
      logger,
      steerOptions("second-client"),
    );

    startHeld.resolve();
    await expect(second).resolves.toMatchObject({ disposition: "turn_started" });
    await vi.waitFor(() => expect(session.startPrompts).toEqual(["FIRST", "SECOND"]));
    expect(session.interruptCount).toBe(0);
  } finally {
    startHeld.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("answers whether an agent's session can steer a running turn", async () => {
  const steering = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const plain = new TestAgentSession({ provider: "claude", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-can-steer-"));
  const clientFor = (session: AgentSession) =>
    new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
  const manager = new AgentManager({
    clients: { codex: clientFor(steering), claude: clientFor(plain) },
    logger,
  });
  try {
    const steerable = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const unsteerable = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    expect(manager.canSteer(steerable.id)).toBe(true);
    expect(manager.canSteer(unsteerable.id)).toBe(false);
    expect(manager.canSteer("00000000-0000-4000-8000-000000000000")).toBe(false);
    await manager.closeAgent(steerable.id);
    await manager.closeAgent(unsteerable.id);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders an accepted steer before output emitted while acknowledgement is pending", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  class HeldAcceptedSteerSession extends SteeringTestSession {
    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      this.steerCount += 1;
      expect(options.expectedTurnId).toBe("active-turn-1");
      entered.resolve();
      await release.promise;
      return { status: "accepted" };
    }
  }
  const session = new HeldAcceptedSteerSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    const consume = (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const steer = manager.steerAgentRun(agent.id, "hello", {
      clientMessageId: "hello-client",
    });
    await entered.promise;
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "terminal output" },
    });
    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "active-turn-1",
    });
    expect(manager.getTimeline(agent.id)).not.toContainEqual(
      expect.objectContaining({ type: "assistant_message", text: "terminal output" }),
    );

    release.resolve();
    await expect(steer).resolves.toEqual({ status: "accepted" });
    await consume;
    const rows = manager.fetchTimeline(agent.id, { limit: 0 }).rows.filter((row) => {
      return (
        (row.item.type === "user_message" && row.item.text === "hello") ||
        (row.item.type === "assistant_message" && row.item.text === "terminal output")
      );
    });
    expect(rows).toMatchObject([
      { item: { type: "user_message", text: "hello" }, turnId: "active-turn-1" },
      {
        item: { type: "assistant_message", text: "terminal output" },
        turnId: "active-turn-1",
      },
    ]);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders buffered pre-steer output before an immediately accepted steer", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-buffer-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    agentStreamCoalesceWindowMs: 60_000,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "pre-steer output" },
    });
    await expect(
      manager.steerAgentRun(agent.id, "hello", { clientMessageId: "hello-client" }),
    ).resolves.toEqual({ status: "accepted" });

    const rows = manager.fetchTimeline(agent.id, { limit: 0 }).rows.filter((row) => {
      return (
        (row.item.type === "assistant_message" && row.item.text === "pre-steer output") ||
        (row.item.type === "user_message" && row.item.text === "hello")
      );
    });
    expect(rows).toMatchObject([
      {
        item: { type: "assistant_message", text: "pre-steer output" },
        turnId: "active-turn-1",
      },
      { item: { type: "user_message", text: "hello" }, turnId: "active-turn-1" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a steer the provider names without echoing it can be rewound to", async () => {
  // Claude takes a steered message into the running turn without echoing it back as a user
  // message, so the id it minted for the message reaches the manager only through the admission.
  class SilentSteeringSession extends SteeringTestSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindConversation: true,
    };
    rewindMessageIds: string[] = [];

    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      if (options.expectedTurnId !== `active-turn-${this.startCount}`) {
        return { status: "unavailable" };
      }
      return { status: "accepted", providerMessageId: `provider-${options.clientMessageId}` };
    }

    async revertConversation({ messageId }: { messageId: string }): Promise<void> {
      this.rewindMessageIds.push(messageId);
    }
  }
  const session = new SilentSteeringSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-rewind-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    await expect(
      manager.steerAgentRun(agent.id, "steered", { clientMessageId: "steer-client" }),
    ).resolves.toMatchObject({ status: "accepted" });
    const row = manager
      .fetchTimeline(agent.id, { limit: 0 })
      .rows.find((candidate) => candidate.item.type === "user_message");
    expect(row).toMatchObject({
      providerMessageId: "provider-steer-client",
      item: { text: "steered", clientMessageId: "steer-client" },
    });

    await manager.rewind(agent.id, "steer-client", "conversation");
    expect(session.rewindMessageIds).toEqual(["provider-steer-client"]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

async function assertConcurrentReplacementAfterSteer(kind?: "directory" | "local_checkout") {
  const entered = deferred<void>();
  const release = deferred<void>();
  class HeldAcceptedSteerSession extends SteeringTestSession {
    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      _options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      this.steerCount += 1;
      entered.resolve();
      await release.promise;
      return { status: "accepted" };
    }
  }
  const session = new HeldAcceptedSteerSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-replace-order-"));
  const workspaces = new FileBackedWorkspaceRegistry(join(workdir, "workspaces.json"), logger);
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  let replacementRun: AsyncGenerator<AgentStreamEvent> | undefined;
  try {
    const workspaceId = kind ? "workspace" : undefined;
    if (workspaceId && kind) {
      const timestamp = new Date().toISOString();
      await workspaces.initialize();
      await workspaces.upsert(
        createPersistedWorkspaceRecord({
          workspaceId,
          projectId: "project",
          cwd: workdir,
          kind,
          displayName: "Test",
          createdAt: timestamp,
          updatedAt: timestamp,
        }),
      );
      manager.configureRewindCheckpoints({
        paseoHome: workdir,
        projects: { get: async () => null },
        workspaces,
      });
    }
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId,
    });
    agentId = agent.id;
    const initial = manager.streamAgent(agent.id, "initial");
    const consumeInitial = (async () => {
      for await (const _event of initial) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const steer = manager.steerAgentRun(agent.id, "hello", {
      clientMessageId: "hello-client",
    });
    await entered.promise;
    const replacement = manager.replaceAgentRun(agent.id, "replacement", {
      clientMessageId: "replacement-client",
    });
    await Promise.resolve();
    expect(session.interruptCount).toBe(0);

    release.resolve();
    await expect(steer).resolves.toEqual({ status: "accepted" });
    replacementRun = await replacement;
    await expect(replacementRun.next()).resolves.toEqual({
      done: false,
      value: { type: "turn_started", provider: "codex", turnId: "active-turn-2" },
    });
    await consumeInitial;

    expect(session.startPrompts).toEqual(["initial", "replacement"]);
    expect(session.interruptCount).toBe(1);
    expect(
      manager
        .fetchTimeline(agent.id, { limit: 0 })
        .rows.filter((row) => row.item.type === "user_message")
        .map((row) => row.item),
    ).toMatchObject([
      { text: "hello", clientMessageId: "hello-client" },
      { text: "replacement", clientMessageId: "replacement-client" },
    ]);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    await replacementRun?.return(undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
}

test("orders a concurrent replacement after a pending accepted steer", () =>
  assertConcurrentReplacementAfterSteer());

test.each(["directory", "local_checkout"] as const)(
  "orders a concurrent replacement after a pending accepted steer in a registered %s",
  (kind) => assertConcurrentReplacementAfterSteer(kind),
);

test("does not replace a newer foreground turn after unavailable steer fallback is admitted", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-steer-"));
  const client = new (class extends TestAgentClient {
    override async createSession() {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    beforeSteerUnavailableFallback: async () => {
      entered.resolve();
      await release.promise;
    },
    logger,
  });
  let agentId: string | null = null;
  let consumeB: Promise<void> | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const a = manager.streamAgent(agent.id, "A");
    const consumeA = (async () => {
      for await (const _ of a) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    const send = startAgentRun(manager, agent.id, "hello", logger, {
      replaceRunning: true,
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "hello-client" },
    });
    const rejected = expect(send).rejects.toThrow(
      "Active turn changed before steering could be delivered",
    );
    await entered.promise;
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await consumeA;
    const b = manager.streamAgent(agent.id, "B");
    consumeB = (async () => {
      for await (const _ of b) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    release.resolve();
    await rejected;
    expect(manager.getAgent(agent.id)?.activeForegroundTurnId).toBe("active-turn-2");
    expect(session.interruptCount).toBe(0);
    expect(session.startPrompts).not.toContain("hello");
    expect(
      manager
        .getTimeline(agent.id)
        .some((item) => item.type === "user_message" && item.clientMessageId === "hello-client"),
    ).toBe(false);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    await Promise.race([
      consumeB ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent interrupting sends each start their own turn in order", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session, "interrupt");
  try {
    const prompts = ["first interrupt", "second interrupt", "third interrupt"];
    await Promise.all(
      prompts.map((prompt) =>
        startAgentRun(manager, agentId, prompt, logger, {
          replaceRunning: true,
          activeTurnBehavior: "interrupt",
          runOptions: { clientMessageId: prompt },
        }),
      ),
    );
    await manager.waitForAgentRunStart(agentId);
    expect(session.startPrompts.slice(-3)).toEqual(prompts);
    expect(manager.getAgent(agentId)?.activeForegroundTurnId).toBe(
      `active-turn-${session.startCount}`,
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("Stop can cancel startup while an interrupting send waits behind it", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  class SlowStartSession extends SteeringTestSession {
    starting = false;
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (prompt === "slow startup") {
        this.starting = true;
        entered.resolve();
        await release.promise;
        this.starting = false;
      }
      return super.startTurn(prompt);
    }
    override async interrupt(): Promise<void> {
      if (this.starting) release.resolve();
      await super.interrupt();
    }
  }
  const session = new SlowStartSession({ provider: "codex", cwd: process.cwd() });
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session, "interrupt");
  try {
    await startAgentRun(manager, agentId, "slow startup", logger, { replaceRunning: true });
    await entered.promise;
    const replacement = startAgentRun(manager, agentId, "queued replacement", logger, {
      replaceRunning: true,
    });
    void replacement.catch(() => undefined);
    const stop = manager.cancelAgentRun(agentId);
    await vi.waitFor(() => expect(session.interruptCount).toBe(3), { timeout: 1000 });
    await stop;
    await replacement;
    await manager.waitForAgentRunStart(agentId);
    expect(session.startPrompts.slice(-2)).toEqual(["slow startup", "queued replacement"]);
  } finally {
    release.resolve();
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an interrupting send replaces a turn whose start never finishes", async () => {
  class StalledStartSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (prompt === "stalled start") {
        this.startPrompts.push(prompt);
        return new Promise(() => {});
      }
      return super.startTurn(prompt);
    }
  }
  const session = new StalledStartSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stalled-start-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await startAgentRun(manager, agent.id, "stalled start", logger, { replaceRunning: true });
    await startAgentRun(manager, agent.id, "recovery", logger, {
      replaceRunning: true,
      activeTurnBehavior: "interrupt",
    });
    expect(session.startPrompts).toEqual(["stalled start", "recovery"]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steers a tracked autonomous turn without creating a replacement run", async () => {
  const session = new SteeringTestSession({ provider: "claude", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-autonomous-steer-"));
  const client = new (class extends TestAgentClient {
    override async createSession() {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { claude: client }, logger });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    session.pushEvent({ type: "turn_started", provider: "claude", turnId: "active-turn-0" });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.activeTurnId).toBe("active-turn-0"));

    const result = await startAgentRun(manager, agent.id, "autonomous follow-up", logger, {
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "autonomous-follow-up-client" },
    });

    expect(result).toEqual({ disposition: "steered" });
    expect(session.steerCount).toBe(1);
    expect(session.interruptCount).toBe(0);
    expect(manager.getAgent(agent.id)?.activeTurnId).toBe("active-turn-0");
    expect(manager.getAgent(agent.id)?.activeForegroundTurnId).toBeNull();
    expect(manager.getTimeline(agent.id)).toContainEqual(
      expect.objectContaining({
        type: "user_message",
        text: "autonomous follow-up",
        clientMessageId: "autonomous-follow-up-client",
      }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("isolated rewind falls back from steering to the normal replacement path", async () => {
  const session = new SteeringTestSession({ provider: "claude", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    await startAgentRun(manager, agentId, "/rewind submitted-message-id", logger, {
      replaceRunning: true,
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "rewind-client" },
    });
    await manager.waitForAgentRunStart(agentId);
    expect(session.interruptCount).toBe(2);
    expect(session.startPrompts).toContain("/rewind submitted-message-id");
    expect(manager.getTimeline(agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "rewind-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("missing steer operation interrupts once and starts one replacement turn", async () => {
  const session = new UnsupportedSteeringSession({ provider: "codex", cwd: process.cwd() });
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    expect(session.interruptCount).toBe(1);
    expect(session.startCount).toBe(2);
    expect(manager.getTimeline(agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "replacement-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("ambiguous steer failure leaves the active turn untouched", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = new Error("connection lost after delivery");
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-ambiguous-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await expect(
      startAgentRun(manager, agent.id, "must not resend", logger, {
        replaceRunning: true,
        activeTurnBehavior: "steer",
        runOptions: { clientMessageId: "ambiguous-client" },
      }),
    ).rejects.toThrow("connection lost after delivery");
    expect(session.interruptCount).toBe(0);
    expect(session.startCount).toBe(1);
    expect(manager.getTimeline(agent.id)).not.toContainEqual(
      expect.objectContaining({ clientMessageId: "ambiguous-client" }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steering records concurrent early echoes as canonical submitted prompts", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-"));
  const session = new SteeringTestSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const stream = manager.streamAgent(agent.id, "start");
    void (async () => {
      for await (const _event of stream) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await Promise.all([
      manager.steerAgentRun(agent.id, "one", { clientMessageId: "client-one" }),
      manager.steerAgentRun(agent.id, "two", { clientMessageId: "client-two" }),
    ]);
    const rows = manager.getTimeline(agent.id).filter((item) => item.type === "user_message");
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ messageId: "client-one", clientMessageId: "client-one" }),
        expect.objectContaining({ messageId: "client-two", clientMessageId: "client-two" }),
      ]),
    );
    expect(rows.filter((item) => item.clientMessageId === "client-one")).toHaveLength(1);
    expect(rows.filter((item) => item.clientMessageId === "client-two")).toHaveLength(1);
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

class McpCapableTestAgentClient extends TestAgentClient {
  override readonly capabilities = {
    ...TEST_CAPABILITIES,
    supportsMcpServers: true,
  };

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.createdConfigs.push(config);
    return new McpCapableTestAgentSession(config);
  }

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    return new McpCapableTestAgentSession({
      ...config,
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
    });
  }
}

class ControlledInterruptSession extends TestAgentSession {
  interruptCalled = false;

  constructor(
    config: AgentSessionConfig,
    readonly turnId: string,
    private readonly interruptBehavior: (session: ControlledInterruptSession) => Promise<void>,
  ) {
    super(config);
  }

  override async startTurn(): Promise<{ turnId: string }> {
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId: this.turnId });
    }, 0);
    return { turnId: this.turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCalled = true;
    await this.interruptBehavior(this);
  }
}

interface ControlledInterruptFixture {
  agentId: string;
  manager: AgentManager;
  session: ControlledInterruptSession;
  startForegroundRun(): Promise<void>;
  cleanup(): Promise<void>;
}

async function createControlledInterruptFixture(options: {
  name: string;
  agentId: string;
  turnId: string;
  interrupt: (session: ControlledInterruptSession) => Promise<void>;
}): Promise<ControlledInterruptFixture> {
  const workdir = mkdtempSync(join(tmpdir(), `agent-manager-${options.name}-`));
  const session = new ControlledInterruptSession(
    { provider: "codex", cwd: workdir },
    options.turnId,
    options.interrupt,
  );
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
    idFactory: () => options.agentId,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  return {
    agentId: agent.id,
    manager,
    session,
    async startForegroundRun() {
      const run = manager.streamAgent(agent.id, "exercise cancellation");
      void (async () => {
        for await (const _event of run) {
          // Keep the foreground stream subscribed until the controlled turn settles.
        }
      })();
      await manager.waitForAgentRunStart(agent.id);
    },
    async cleanup() {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

class HeldRuntimeInfoSession extends TestAgentSession {
  private readonly runtimeInfoRequested = deferred<void>();
  private readonly runtimeInfoAllowed = deferred<void>();

  override async getRuntimeInfo() {
    this.runtimeInfoRequested.resolve();
    await this.runtimeInfoAllowed.promise;
    return await super.getRuntimeInfo();
  }

  waitForRuntimeInfo(): Promise<void> {
    return this.runtimeInfoRequested.promise;
  }

  finishRuntimeInfo(): void {
    this.runtimeInfoAllowed.resolve();
  }
}

class HeldRuntimeInfoClient extends TestAgentClient {
  private readonly sessionCreated = deferred<HeldRuntimeInfoSession>();
  private session: HeldRuntimeInfoSession | null = null;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.session = new HeldRuntimeInfoSession(config);
    this.sessionCreated.resolve(this.session);
    return this.session;
  }

  async waitForRuntimeInfo(): Promise<void> {
    const session = await this.sessionCreated.promise;
    await session.waitForRuntimeInfo();
  }

  finishRuntimeInfo(): void {
    this.requireSession().finishRuntimeInfo();
  }

  private requireSession(): HeldRuntimeInfoSession {
    if (!this.session) {
      throw new Error("Expected a created session");
    }
    return this.session;
  }
}

class StreamingAssistantSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;
  readonly id = randomUUID();
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnIdCounter = 0;

  constructor(private readonly config: AgentSessionConfig) {}

  async run(): Promise<AgentRunResult> {
    return {
      sessionId: this.id,
      finalText: "",
      timeline: [],
    };
  }

  async startTurn(): Promise<{ turnId: string }> {
    const turnId = `turn-${++this.turnIdCounter}`;
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: "final " },
      });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: "reply" },
      });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return {
      provider: this.provider,
      sessionId: this.id,
    };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class StreamingAssistantClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return new StreamingAssistantSession(config);
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    return new StreamingAssistantSession({
      provider: "codex",
      cwd: config?.cwd ?? process.cwd(),
    });
  }
}

interface FakeCodexEmitterArgs {
  turnItems?: AgentTimelineItem[];
  historyItems?: AgentTimelineItem[];
  /** Metrics the provider attaches to the turn it completes. */
  turnMetrics?: AgentMetric[];
  /** A raw replay, for history that is more than timeline items. */
  history?: AgentStreamEvent[];
}

function fakeCodexEmitting(args: FakeCodexEmitterArgs): AgentClient {
  const turnItems = args.turnItems ?? [];
  const historyItems = args.historyItems ?? [];

  class FakeCodexSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-fake-codex";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        for (const item of turnItems) {
          this.pushEvent({ type: "timeline", provider: this.provider, item, turnId });
        }
        this.pushEvent({
          type: "turn_completed",
          provider: this.provider,
          turnId,
          ...(args.turnMetrics ? { metrics: args.turnMetrics } : {}),
        });
      }, 0);
      return { turnId };
    }

    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield* args.history ?? [];
      for (const item of historyItems) {
        yield { type: "timeline", provider: this.provider, item };
      }
    }
  }

  return {
    provider: "codex",
    capabilities: TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession(config: AgentSessionConfig) {
      return new FakeCodexSession(config);
    },
    async resumeSession(_handle, config) {
      return new FakeCodexSession({ provider: "codex", cwd: config?.cwd ?? process.cwd() });
    },
  };
}

const logger = createTestLogger();

test("lifecycle preparation drains accepted messages, waits for their starts, and reopens on failure", async () => {
  const startEntered = deferred<void>();
  const startHeld = deferred<void>();
  const saving = deferred<void>();
  const write = deferred<void>();
  const session = new (class extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      startEntered.resolve();
      await startHeld.promise;
      this.startPrompts.push(prompt);
      return { turnId: `active-turn-${++this.startCount}` };
    }
  })({ provider: "codex", cwd: process.cwd() });
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {
    workspaceId: undefined,
  });
  const delivery = createAgentMessageDelivery({
    dispatch: async ({ recipientId, prompt }) =>
      (await startAgentRun(manager, recipientId, prompt, logger)).disposition,
    onError: (error) => {
      throw error;
    },
  });
  const enqueue = () =>
    delivery.enqueue({
      recipientId: agent.id,
      prompt: "queued work",
      source: { kind: "agent-message", agentId: "sender" },
    });
  const capture = vi.fn(async () => {
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
    saving.resolve();
    await write.promise;
  });
  const lifecycle = createLifecyclePreparation({
    pauseDelivery: () => delivery.pauseAdmission(),
    pauseRunAdmission: () => manager.pauseRunAdmission(),
    waitForAdmittedRunsToStart: () => manager.waitForAdmittedRunsToStart(),
    capture,
  });
  try {
    const receipt = enqueue();
    const prepare = lifecycle.prepare(true);
    void prepare.catch(() => undefined);
    await expect(lifecycle.prepare(true)).rejects.toThrow("already in progress");
    await expect(lifecycle.prepare(false)).rejects.toThrow("already in progress");
    await startEntered.promise;
    expect(receipt.status).toBe("queued");
    expect(capture).not.toHaveBeenCalled();
    expect(enqueue).toThrow("preparing for shutdown");
    startHeld.resolve();
    await saving.promise;
    await expect(receipt.dispatched).resolves.toBe("turn_started");
    await expect(manager.replaceAgentRun(agent.id, "new work")).rejects.toBeInstanceOf(
      AgentManagerShuttingDownError,
    );
    await expect(manager.steerAgentRun(agent.id, "new steer")).rejects.toBeInstanceOf(
      AgentManagerShuttingDownError,
    );
    await expect(startAgentRun(manager, agent.id, "new prompt", logger)).rejects.toBeInstanceOf(
      AgentManagerShuttingDownError,
    );
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle"));

    write.reject(new Error("disk full"));
    await expect(prepare).rejects.toThrow("disk full");
    capture.mockResolvedValueOnce(undefined);
    const retryReceipt = enqueue();
    await lifecycle.prepare(false);
    await expect(retryReceipt.dispatched).resolves.toBe("turn_started");
    await expect(lifecycle.prepare(false)).rejects.toThrow("already in progress");
    await lifecycle.beforeStop(false);
    expect(capture.mock.calls).toEqual([[true], [false]]);
    expect(enqueue).toThrow("preparing for shutdown");
    expect(() => manager.streamAgent(agent.id, "after acknowledgement")).toThrow(
      AgentManagerShuttingDownError,
    );
  } finally {
    startHeld.resolve();
    write.resolve();
    await delivery.close();
    await manager.closeAgent(agent.id);
  }
});

test("does not register a session that finishes starting after shutdown begins", async () => {
  const client = new HeldAgentCreationClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000100",
  });

  const creation = manager.createAgent(
    {
      provider: "codex",
      cwd: process.cwd(),
    },
    undefined,
    { workspaceId: undefined },
  );
  await client.waitForCreationToStart();

  manager.prepareForShutdown();
  client.finishCreating();

  await expect(creation).rejects.toThrow("Agent manager is shutting down");
  expect({ agents: manager.listAgents(), sessionClosed: client.createdSessionClosed }).toEqual({
    agents: [],
    sessionClosed: true,
  });
});

test("flush waits for rejected session cleanup that starts after shutdown", async () => {
  const client = new HeldAgentCreationAndCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000098",
  });

  const creation = manager
    .createAgent(
      {
        provider: "codex",
        cwd: process.cwd(),
      },
      undefined,
      { workspaceId: undefined },
    )
    .catch((error: unknown) => error);
  await client.waitForCreationToStart();

  manager.prepareForShutdown();
  let flushResolved = false;
  const flushing = manager.flushForShutdown().then(() => {
    flushResolved = true;
    return undefined;
  });
  client.finishCreating();
  await client.waitForCloseToStart();

  try {
    expect(flushResolved).toBe(false);
  } finally {
    client.finishClosing();
  }

  expect(await creation).toBeInstanceOf(AgentManagerShuttingDownError);
  await flushing;
  expect(manager.listAgents()).toEqual([]);
});

test("does not persist an initializing session after shutdown closes it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-register-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldRuntimeInfoClient();
  const agentId = "00000000-0000-4000-8000-000000000099";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    const creation = manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    await client.waitForRuntimeInfo();

    manager.prepareForShutdown();
    const closing = manager.closeAgent(agentId);
    client.finishRuntimeInfo();

    await expect(creation).rejects.toBeInstanceOf(AgentManagerShuttingDownError);
    await closing;
    await storage.flush();
    expect({ agents: manager.listAgents(), record: await storage.get(agentId) }).toMatchObject({
      agents: [],
      record: { lastStatus: "closed" },
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reload leaves a closed durable snapshot when shutdown starts during the swap", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-reload-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const agentId = "00000000-0000-4000-8000-000000000097";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    const reload = manager.reloadAgentSession(agentId).catch((error: unknown) => error);
    await client.waitForCloseToStart();

    manager.prepareForShutdown();
    const closing = Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    client.finishClosing();

    await closing;
    expect(await reload).toBeInstanceOf(AgentManagerShuttingDownError);
    await manager.flush();
    await storage.flush();
    expect({
      agents: manager.listAgents(),
      record: await storage.get(agentId),
      replacementSessionClosed: client.replacementSessionClosed,
    }).toMatchObject({
      agents: [],
      record: { lastStatus: "closed" },
      replacementSessionClosed: false,
    });
  } finally {
    client.finishClosing();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reload does not create a replacement when the closed snapshot cannot be persisted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-persist-failure-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new HeldReloadCloseClient();
  const agentId = "00000000-0000-4000-8000-000000000096";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    await storage.flush();
    rmSync(storagePath, { recursive: true, force: true });
    writeFileSync(storagePath, "blocks the storage directory");

    const reload = manager.reloadAgentSession(agentId).catch((error: unknown) => error);
    await client.waitForCloseToStart();
    client.finishClosing();

    expect(await reload).toBeInstanceOf(Error);
    await manager.flushForShutdown();
    expect({
      agents: manager.listAgents(),
      originalSessionClosed: client.originalSessionClosed,
      replacementSessionClosed: client.replacementSessionClosed,
    }).toEqual({
      agents: [],
      originalSessionClosed: true,
      replacementSessionClosed: false,
    });
  } finally {
    client.finishClosing();
    await manager.flushForShutdown().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("normalizeConfig injects the provider default model while leaving mode omitted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000101",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.model).toBe("gpt-5.4");
  expect(snapshot.config.modeId).toBeUndefined();
});

test("normalizeConfig leaves Claude mode omitted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-claude-default-test-"));
  const manager = new AgentManager({
    clients: { claude: new TestAgentClient("claude") },
    logger,
  });

  const snapshot = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  expect(snapshot.config.modeId).toBeUndefined();
});

test("normalizeConfig does not ask the provider to synthesize an omitted mode", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mode-default-test-"));
  class CapabilityAwareClient extends TestAgentClient {
    resolveDefaultModeCalls = 0;

    override async resolveDefaultModeId(input: ResolveAgentDefaultModeInput): Promise<string> {
      this.resolveDefaultModeCalls += 1;
      return input.env?.CLAUDE_CODE_USE_BEDROCK === "1" ? "default" : "auto";
    }
  }
  const client = new CapabilityAwareClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
    env: { CLAUDE_CODE_USE_BEDROCK: "1" },
  });

  expect(snapshot.config.modeId).toBeUndefined();
  expect(client.resolveDefaultModeCalls).toBe(0);
});

test("createAgent forwards request env into the spawned provider process", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-env-test-"));
  const client = new EnvProbeAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    logger,
    idFactory: () => "00000000-0000-4000-8000-00000000e001",
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      {
        env: {
          CHUNK14_PROBE: "expected",
        },
        workspaceId: undefined,
      },
    );

    await expect(client.probe).resolves.toEqual({
      probe: "expected",
      agentId: "00000000-0000-4000-8000-00000000e001",
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("normalizeConfig strips legacy 'default' model id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000102",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "default",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.model).toBe("gpt-5.4");
  expect(snapshot.config.modeId).toBeUndefined();
});

test("listDraftCommands returns no commands without guessing a missing model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-commands-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class DraftCommandClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }
  const client = new DraftCommandClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(manager.listDraftCommands({ provider: "codex", cwd: workdir })).resolves.toEqual([]);

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(0);
});

test("listDraftCommands uses explicit model config without default model fetching", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-commands-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftCommand: AgentSlashCommand = {
    name: "review",
    description: "Review changes",
    argumentHint: "",
    kind: "command",
  };
  class DraftCommandSession extends TestAgentSession {
    override async listCommands(): Promise<AgentSlashCommand[]> {
      return [draftCommand];
    }
  }
  class DraftCommandClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    readonly commandConfigs: AgentSessionConfig[] = [];

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      this.commandConfigs.push(config);
      return new DraftCommandSession(config);
    }
  }
  const client = new DraftCommandClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  const commands = await manager.listDraftCommands({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });

  expect(commands).toEqual([draftCommand]);
  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(1);
  expect(client.commandConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.4",
    },
  ]);
});

test("listDraftControls does not start a fallback session without a model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(manager.listDraftControls({ provider: "codex", cwd: workdir })).resolves.toEqual({
    controls: [],
    options: {},
  });

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(0);
});

test("listDraftControls uses client feature listing without a model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftControl = createControl({ key: "auto_accept", label: "Auto Accept" });
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;
    readonly featureConfigs: AgentSessionConfig[] = [];

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }

    async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
      this.featureConfigs.push(config);
      return { controls: [draftControl], options: config.providerOptions ?? {} };
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.listDraftControls({
      provider: "codex",
      cwd: workdir,
      providerOptions: { auto_accept: true },
    }),
  ).resolves.toEqual({ controls: [draftControl], options: { auto_accept: true } });

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(1);
  expect(client.featureConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      providerOptions: { auto_accept: true },
    },
  ]);

  // Options without a control come back too.
  await expect(
    manager.listDraftControls({
      provider: "codex",
      cwd: workdir,
      providerOptions: { auto_accept: true, sandbox_mode: "workspace-write" },
    }),
  ).resolves.toEqual({
    controls: [draftControl],
    options: { auto_accept: true, sandbox_mode: "workspace-write" },
  });
});

test("listDraftControls uses explicit model config without default model fetching", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftControl = createControl({ key: "web_search", label: "Fast mode" });
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    readonly featureConfigs: AgentSessionConfig[] = [];

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }

    async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
      this.featureConfigs.push(config);
      return { controls: [draftControl], options: config.providerOptions ?? {} };
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  const draft = await manager.listDraftControls({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });

  expect(draft).toEqual({ controls: [draftControl], options: {} });
  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.featureConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.4",
    },
  ]);
});

test("listDraftControls reports the Fast selection a fresh Cursor draft opens with", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-cursor-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const fakeAgentPath = fileURLToPath(
    new URL("./providers/test-utils/fake-acp-agent.mjs", import.meta.url),
  );
  const scenario = {
    options: [
      {
        id: "fast",
        name: "Fast",
        type: "select",
        currentValue: "true",
        options: [
          { value: "false", name: "Off" },
          { value: "true", name: "Fast" },
        ],
      },
    ],
  };
  // The registry maps "cursor" onto the generic ACP provider id; this manager has no registry.
  const client = new CursorACPAgentClient({
    logger,
    command: [process.execPath, fakeAgentPath, JSON.stringify(scenario)],
  });
  const manager = new AgentManager({ clients: { acp: client }, registry: storage, logger });
  const controls = [
    expect.objectContaining({ type: "toggle", key: "auto_accept" }),
    expect.objectContaining({
      type: "select",
      key: "fast",
      choices: [
        { value: "false", label: "Off" },
        { value: "true", label: "Fast" },
      ],
    }),
  ];

  // Nobody set Fast, so the draft shows the value the agent opens with.
  await expect(manager.listDraftControls({ provider: "acp", cwd: workdir })).resolves.toEqual({
    controls,
    options: { fast: "true" },
  });

  // A set value stands over the probe's reading.
  await expect(
    manager.listDraftControls({
      provider: "acp",
      cwd: workdir,
      providerOptions: { fast: "false" },
    }),
  ).resolves.toEqual({ controls, options: { fast: "false" } });
});

test("createAgent injects daemon append system prompt at runtime only", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    appendSystemPrompt: "  Daemon instructions.  ",
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      systemPrompt: "Agent instructions.",
    },
    undefined,
    { workspaceId: undefined },
  );
  const record = await storage.get(snapshot.id);

  expect(client.createdConfigs[0]?.systemPrompt).toBe("Agent instructions.");
  expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toBe("Daemon instructions.");
  expect(snapshot.config).not.toHaveProperty("daemonAppendSystemPrompt");
  expect(record?.config?.systemPrompt).toBe("Agent instructions.");
  expect(record?.config).not.toHaveProperty("daemonAppendSystemPrompt");
});

test("daemon append system prompt is injected into Pi configs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      pi: client as unknown as AgentClient,
    },
    providerDefinitions: {
      pi: { enabled: true },
    },
    registry: storage,
    logger,
    appendSystemPrompt: "Daemon instructions.",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  await manager.createAgent(
    {
      provider: "pi",
      cwd: workdir,
      systemPrompt: "Agent instructions.",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toBe("Daemon instructions.");
});

test("setAgentMode persists the selected mode across session reload", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ModeAwareSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private currentMode: string | null;

    constructor(private readonly config: AgentSessionConfig) {
      this.currentMode = config.modeId ?? null;
    }

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      return { turnId: "turn-1" };
    }

    subscribe(): () => void {
      return () => {};
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: this.config.model ?? null,
        modeId: this.currentMode,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return this.currentMode;
    }

    async setMode(modeId: string): Promise<void> {
      this.currentMode = modeId;
    }

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      return { provider: this.provider, sessionId: this.id };
    }

    async interrupt(): Promise<void> {}
    async close(): Promise<void> {}
  }

  class ModeAwareClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ModeAwareSession(config);
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new ModeAwareSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
        modeId: config?.modeId,
        model: config?.model,
      });
    }

    async fetchCatalog() {
      return {
        models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
        modes: [],
      };
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ModeAwareClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000301",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "auto",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentMode(snapshot.id, "full-access");

  const beforeReload = manager.getAgent(snapshot.id);
  expect(beforeReload?.config.modeId).toBe("full-access");
  expect(beforeReload?.currentModeId).toBe("full-access");

  const reloaded = await manager.reloadAgentSession(snapshot.id);
  expect(reloaded.config.modeId).toBe("full-access");
  expect(reloaded.currentModeId).toBe("full-access");
});

test("reload releases the original writer before resuming the same session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-writer-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ExclusiveWriterClient extends TestAgentClient {
    current: CloseRecordingTestAgentSession | undefined;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.current = new CloseRecordingTestAgentSession(config);
      return this.current;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      if (this.current && !this.current.closed) {
        throw new Error("thread already has an active writer");
      }
      this.current = new CloseRecordingTestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
      this.current.describePersistence = () => ({ provider: "codex", sessionId: handle.sessionId });
      return this.current;
    }
  }
  const client = new ExclusiveWriterClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    for (let i = 0; i < 3; i++) {
      const reloaded = await manager.reloadAgentSession(created.id, undefined, {
        rehydrateFromDisk: true,
      });
      expect(reloaded.id).toBe(created.id);
      expect(reloaded.persistence?.sessionId).toBe(created.persistence?.sessionId);
    }
    await manager.closeAgent(created.id);
  } finally {
    await client.current?.close();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("opening during reload waits for the replacement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-open-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    let opened = false;
    const opening = ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    }).then((agent) => {
      opened = true;
      return agent;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(opened).toBe(false);
    client.finishClosing();
    const replacement = await reloading;
    expect((await opening).session).toBe(replacement.session);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("clearing attention during reload waits for the replacement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-clear-attention-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.markAgentUnread(created.id);
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    let cleared = false;
    const clearing = manager.clearAgentAttention(created.id).then(() => {
      cleared = true;
      return true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cleared).toBe(false);
    client.finishClosing();
    await Promise.all([reloading, clearing]);
    expect(manager.getAgent(created.id)?.attention.requiresAttention).toBe(false);
    expect((await storage.get(created.id))?.requiresAttention).toBe(false);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resuming after a queued attention clear keeps the agent read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-resume-clear-attention-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const handle = manager.getAgent(created.id)!.persistence!;
    await manager.closeAgent(created.id);
    await manager.markAgentUnread(created.id);
    // A loader read the record before the clear landed, then queued the resume behind it.
    const unreadAttention = {
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: new Date(),
    } as const;
    const clearing = manager.clearAgentAttention(created.id);
    const resumed = await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, created.id, {
      attention: unreadAttention,
    });
    await clearing;
    expect(resumed.attention.requiresAttention).toBe(false);
    expect((await storage.get(created.id))?.requiresAttention).toBe(false);
    await manager.closeAgent(created.id);
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("closing during reload leaves the replacement closed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-close-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    const closing = manager.closeAgent(created.id);
    client.finishClosing();
    await Promise.all([reloading, closing]);
    expect(manager.getAgent(created.id)).toBeNull();
    expect(client.replacementSessionClosed).toBe(true);
    expect(await storage.get(created.id)).toMatchObject({ lastStatus: "closed" });
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("every failed reload raises error attention, replacing unread finished attention", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-error-attention-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs: 10 },
    onAgentAttention: ({ reason }) => attentionReasons.push(reason),
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.markAgentUnread(created.id);
    expect(manager.getAgent(created.id)?.attention).toMatchObject({
      attentionReason: "finished",
    });

    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");

    expect(manager.getAgent(created.id)?.lifecycle).toBe("error");
    expect(manager.getAgent(created.id)?.attention).toMatchObject({
      requiresAttention: true,
      attentionReason: "error",
    });
    expect(attentionReasons).toEqual(["error"]);

    await manager.clearAgentAttention(created.id);
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");
    expect(manager.getAgent(created.id)?.attention).toMatchObject({
      requiresAttention: true,
      attentionReason: "error",
    });
    expect(attentionReasons).toEqual(["error", "error"]);

    client.finishClosing();
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("retrying a timed-out reload waits for the original close to finish", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-late-close-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs: 10 },
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");
    expect(manager.getAgent(created.id)?.lifecycle).toBe("error");
    const retry = manager.reloadAgentSession(created.id);
    client.finishClosing();
    expect((await retry).id).toBe(created.id);
    expect(client.originalSessionClosed).toBe(true);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("failed reload retains the closed agent for a later resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-recovery-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class FailingResumeClient extends TestAgentClient {
    fail = true;
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      if (this.fail) throw new Error("resume unavailable");
      return super.resumeSession(handle, config);
    }
  }
  const client = new FailingResumeClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Keep me" },
      undefined,
      { workspaceId: undefined },
    );
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("resume unavailable");
    expect(manager.getAgent(created.id)).toBeNull();
    expect(await storage.get(created.id)).toMatchObject({
      lastStatus: "closed",
      title: "Keep me",
      persistence: created.persistence,
    });
    client.fail = false;
    const recovered = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(recovered.id).toBe(created.id);
    expect((await storage.get(created.id))?.title).toBe("Keep me");
    await manager.closeAgent(created.id);
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["hang", "reject"])(
  "reload does not resume when the previous session close fails: %s",
  async (failure) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-close-timeout-"));
    const storagePath = join(workdir, "agents");
    const storage = new AgentStorage(storagePath, logger);

    class HangingCloseSession extends TestAgentSession {
      closeCalled = false;

      override async close(): Promise<void> {
        this.closeCalled = true;
        if (failure === "reject") throw new Error("close rejected");
        await new Promise(() => {});
      }
    }

    class HangingCloseClient extends TestAgentClient {
      readonly firstSession = new HangingCloseSession({
        provider: "codex",
        cwd: workdir,
      });
      resumeSessionCalls = 0;

      override async createSession(): Promise<AgentSession> {
        return this.firstSession;
      }

      override async resumeSession(
        _handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
      ): Promise<AgentSession> {
        this.resumeSessionCalls += 1;
        return new TestAgentSession({
          provider: "codex",
          cwd: config?.cwd ?? workdir,
        });
      }
    }

    const client = new HangingCloseClient();
    const manager = new AgentManager({
      clients: {
        codex: client,
      },
      registry: storage,
      logger,
      rescueTimeouts: { reloadSessionCloseMs: 10 },
      idFactory: () => "00000000-0000-4000-8000-000000000302",
    });

    try {
      const snapshot = await manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
        },
        undefined,
        { workspaceId: undefined },
      );

      for (let i = 0; i < 2; i++) {
        await expect(manager.reloadAgentSession(snapshot.id)).rejects.toThrow(
          failure === "hang" ? "Timed out closing previous session" : "close rejected",
        );
      }
      expect(client.firstSession.closeCalled).toBe(true);
      expect(client.resumeSessionCalls).toBe(0);
      expect(manager.getAgent(snapshot.id)?.session).toBe(client.firstSession);
    } finally {
      await manager.flush();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("cancelAgentRun preserves running state when the provider interrupt hangs", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-timeout",
    agentId: "00000000-0000-4000-8000-000000000303",
    turnId: "hanging-interrupt-turn",
    interrupt: async () => await new Promise(() => {}),
  });

  try {
    const running = waitForAgentLifecycle(fixture.manager, fixture.agentId, "running");
    fixture.session.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "hanging-interrupt-turn",
    });
    await running;

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "refused",
    });
    expect(fixture.session.interruptCalled).toBe(true);
    expect(fixture.manager.getAgent(fixture.agentId)?.lifecycle).toBe("running");
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun preserves the active turn when the provider rejects the interrupt", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-rejected",
    agentId: "00000000-0000-4000-8000-000000000304",
    turnId: "provider-still-active-turn",
    interrupt: async () => {
      throw new Error("A foreground turn is already active");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "refused",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "running",
      activeForegroundTurnId: "provider-still-active-turn",
    });

    fixture.session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "provider-still-active-turn",
    });
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun succeeds when the foreground turn finishes before the provider rejects the interrupt", async () => {
  let fixture!: ControlledInterruptFixture;
  fixture = await createControlledInterruptFixture({
    name: "interrupt-after-completion",
    agentId: "00000000-0000-4000-8000-000000000305",
    turnId: "naturally-completed-turn",
    interrupt: async (session) => {
      const settled = waitForAgentLifecycle(fixture.manager, fixture.agentId, "idle");
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "naturally-completed-turn",
      });
      await settled;
      throw new Error("turn already completed");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun succeeds when the provider queues completion before rejecting the interrupt", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-queued-completion",
    agentId: "00000000-0000-4000-8000-000000000306",
    turnId: "queued-completion-turn",
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "queued-completion-turn",
      });
      throw new Error("turn already completed");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
  } finally {
    await fixture.cleanup();
  }
});

test.each([
  { binding: "foreground", agentId: "00000000-0000-4000-8000-000000000307" },
  { binding: "autonomous", agentId: "00000000-0000-4000-8000-000000000308" },
] as const)(
  "cancelAgentRun settles a $binding run bound to an already finalized turn",
  async ({ binding, agentId }) => {
    const fixture = await createControlledInterruptFixture({
      name: `interrupt-finalized-${binding}`,
      agentId,
      turnId: "finalized-turn",
      interrupt: async () => {},
    });

    try {
      await fixture.startForegroundRun();
      await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
        status: "settled",
      });

      if (binding === "foreground") {
        await fixture.startForegroundRun();
      } else {
        const running = waitForAgentLifecycle(fixture.manager, fixture.agentId, "running");
        fixture.session.pushEvent({
          type: "turn_started",
          provider: "codex",
          turnId: "finalized-turn",
        });
        await running;
      }

      const cancellation = await Promise.race([
        fixture.manager.cancelAgentRun(fixture.agentId),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 3_000)),
      ]);
      expect(cancellation).toEqual({ status: "settled" });
      expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
        lifecycle: "idle",
        activeForegroundTurnId: null,
      });

      await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
        status: "not_running",
      });
      await fixture.startForegroundRun();
      expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
        lifecycle: "running",
        activeForegroundTurnId: "finalized-turn",
      });
    } finally {
      await fixture.cleanup();
    }
  },
  10_000,
);

test("the provider's terminal for a run bound to an already finalized turn settles the run", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-finalized-provider-terminal",
    agentId: "00000000-0000-4000-8000-000000000309",
    turnId: "finalized-provider-terminal-turn",
    interrupt: async () => {},
  });

  try {
    await fixture.startForegroundRun();
    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });

    await fixture.startForegroundRun();
    const idle = waitForAgentLifecycle(fixture.manager, fixture.agentId, "idle");
    fixture.session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "finalized-provider-terminal-turn",
    });
    const settlement = await Promise.race([
      idle.then(() => "idle" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 1_000)),
    ]);

    expect(settlement).toBe("idle");
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "not_running",
    });
  } finally {
    await fixture.cleanup();
  }
}, 10_000);

test("listProviderAvailability uses registered client keys, including custom providers", async () => {
  const isAvailable = vi.fn(async () => true);
  const customClient: AgentClient = {
    provider: "zai",
    capabilities: TEST_CAPABILITIES,
    isAvailable,
    async createSession() {
      throw new Error("not implemented");
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
  };

  const manager = new AgentManager({
    clients: {
      zai: customClient,
    },
    logger,
  });

  await expect(manager.listProviderAvailability((provider) => provider !== "zai")).resolves.toEqual(
    [{ provider: "zai", available: false, error: null }],
  );
  expect(isAvailable).not.toHaveBeenCalled();
  await expect(manager.listProviderAvailability()).resolves.toEqual([
    {
      provider: "zai",
      available: true,
      error: null,
    },
  ]);
  expect(isAvailable).toHaveBeenCalledOnce();
});

test("createAgent passes daemon launch env through the provider launch context", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;
    lastLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastConfig = config;
      this.lastLaunchContext = launchContext;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastConfig).toEqual({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });
  expect(client.lastLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test.each([
  { provider: "codex", hasHandle: true },
  { provider: "opencode", hasHandle: true },
  { provider: "codex", hasHandle: false },
  { provider: "opencode", hasHandle: false },
])(
  "$provider preserves explicit launch env across reloads and storage-backed resumes (handle: $hasHandle)",
  async ({ provider, hasHandle }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-launch-env-"));
    const storagePath = join(workdir, "agents");
    class LaunchEnvClient extends TestAgentClient {
      lastLaunchContext: AgentLaunchContext | undefined;

      override async createSession(
        config: AgentSessionConfig,
        context?: AgentLaunchContext,
      ): Promise<AgentSession> {
        this.lastLaunchContext = context;
        const session = await super.createSession(config);
        session.describePersistence = () => ({ provider, sessionId: session.id });
        return session;
      }

      override async resumeSession(
        handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
        context?: AgentLaunchContext,
      ): Promise<AgentSession> {
        this.lastLaunchContext = context;
        const session = await super.resumeSession(handle, config, context);
        session.describePersistence = () => ({ provider, sessionId: handle.sessionId });
        return session;
      }
    }

    const client = new LaunchEnvClient(provider);
    let storage = new AgentStorage(storagePath, logger);
    let manager = new AgentManager({ clients: { [provider]: client }, registry: storage, logger });
    const env = { XDG_DATA_HOME: join(workdir, "agent-data"), CUSTOM_EMPTY: "" };
    const expectedEnv = { ...env };
    const agent = await manager.createAgent({ provider, cwd: workdir }, undefined, {
      workspaceId: undefined,
      env,
    });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    env.XDG_DATA_HOME = "caller-mutated";

    await manager.closeAgent(agent.id);
    await manager.flush();

    if (!hasHandle) {
      const record = await storage.get(agent.id);
      if (!record) throw new Error("Created agent was not persisted");
      await storage.upsert({ ...record, persistence: null });
    }

    // Fresh storage and manager instances must read the environment from disk.
    for (let restart = 0; restart < 2; restart += 1) {
      storage = new AgentStorage(storagePath, logger);
      manager = new AgentManager({ clients: { [provider]: client }, registry: storage, logger });
      const resumed = await ensureAgentLoaded(agent.id, {
        agentManager: manager,
        agentStorage: storage,
        logger,
      });
      expect(client.lastLaunchContext).toEqual({
        agentId: agent.id,
        env: { ...expectedEnv, PASEO_AGENT_ID: agent.id, PASEO_AGENT_CWD: workdir },
      });
      await manager.reloadAgentSession(agent.id);
      expect(client.lastLaunchContext).toEqual({
        agentId: agent.id,
        env: { ...expectedEnv, PASEO_AGENT_ID: agent.id, PASEO_AGENT_CWD: workdir },
      });
      expect(toAgentPayload(resumed)).not.toHaveProperty("launchEnv");
      expect(toAgentPayload(resumed).persistence?.metadata).not.toHaveProperty("launchEnv");
      await manager.closeAgent(agent.id);
      await manager.flush();
    }
  },
);

test("createAgent and resume give the agent its workspace id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-workspace-env-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    createLaunchContext: AgentLaunchContext | undefined;
    resumeLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.createLaunchContext = launchContext;
      return new TestAgentSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.resumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      return new TestAgentSession({ ...metadata, ...overrides, provider: "codex", cwd: workdir });
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000140",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: "ws-agent-home",
  });
  expect(client.createLaunchContext?.env).toEqual({
    PASEO_AGENT_ID: snapshot.id,
    PASEO_AGENT_CWD: workdir,
    PASEO_WORKSPACE_ID: "ws-agent-home",
  });

  // The stored record supplies the workspace when the caller doesn't.
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "workspace-env-session",
    metadata: { provider: "codex", cwd: workdir },
  };
  const expectedEnv = {
    PASEO_AGENT_ID: snapshot.id,
    PASEO_AGENT_CWD: workdir,
    PASEO_WORKSPACE_ID: "ws-agent-home",
  };

  await manager.closeAgent(snapshot.id);
  const resumed = await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, snapshot.id);
  expect(client.resumeLaunchContext?.env).toEqual(expectedEnv);
  expect(resumed.workspaceId).toBe("ws-agent-home");
  expect((await storage.get(snapshot.id))?.workspaceId).toBe("ws-agent-home");

  // Each restart reads what the previous resume stored.
  client.resumeLaunchContext = undefined;
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, snapshot.id);
  expect(client.resumeLaunchContext?.env).toEqual(expectedEnv);
});

test("createAgent passes persistSession to provider create options", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastCreateOptions: AgentCreateSessionOptions | undefined;

    override async createSession(
      config: AgentSessionConfig,
      _launchContext?: AgentLaunchContext,
      options?: AgentCreateSessionOptions,
    ): Promise<AgentSession> {
      this.lastCreateOptions = options;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { persistSession: false, workspaceId: undefined },
  );

  expect(client.lastCreateOptions).toEqual({ persistSession: false });

  rmSync(workdir, { recursive: true, force: true });
});

test("createAgent persists workspaceId on the stored record and emits it in the snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000000a1",
  });

  try {
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: "wks_owner" },
    );

    expect(agent.workspaceId).toBe("wks_owner");
    expect(toAgentPayload(agent).workspaceId).toBe("wks_owner");

    const record = await storage.get(agent.id);
    expect(record?.workspaceId).toBe("wks_owner");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent rechecks a parent archive queued before creation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-create-parent-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const config = { provider: "codex", cwd: workdir } as const;

  try {
    const parent = await manager.createAgent(config, undefined, { workspaceId: "workspace" });
    const archive = manager.archiveAgent(parent.id);
    await expect(
      manager.createAgent(config, undefined, {
        workspaceId: "workspace",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      }),
    ).rejects.toThrow(`Parent agent ${parent.id} is missing or archived.`);
    await archive;
  } finally {
    await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent inherits the current parent workspace and cwd inside the creation lock", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-create-parent-cwd-"));
  const otherCwd = mkdtempSync(join(tmpdir(), "agent-manager-create-other-cwd-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: "parent-workspace",
  });

  try {
    const child = await manager.createAgent({ provider: "codex", cwd: otherCwd }, undefined, {
      workspaceId: "requested-workspace",
      inheritParentWorkspace: true,
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    });

    expect(child.workspaceId).toBe("parent-workspace");
    expect(child.cwd).toBe(workdir);
  } finally {
    await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
    rmSync(workdir, { recursive: true, force: true });
    rmSync(otherCwd, { recursive: true, force: true });
  }
});

test("createAgent rejects an explicit workspace after the parent moves", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-create-explicit-workspace-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const config = { provider: "codex", cwd: workdir } as const;

  try {
    const root = await manager.createAgent(config, undefined, { workspaceId: "origin-workspace" });
    const parent = await manager.createAgent(config, undefined, {
      workspaceId: "origin-workspace",
      labels: { [PARENT_AGENT_ID_LABEL]: root.id },
    });
    await manager.moveSubagentToWorkspace(parent.id, {
      allocateWorkspace: async () => ({ workspaceId: "destination-workspace" }),
    });

    await expect(
      manager.createAgent(config, undefined, {
        workspaceId: "origin-workspace",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      }),
    ).rejects.toThrow(
      "Agent sessions cannot create a project or workspace. Subagents must reuse the current workspace.",
    );
  } finally {
    await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent injects paseo MCP server only into provider launch config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(client.lastConfig?.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: `http://127.0.0.1:6767/mcp/agents?callerAgentId=${snapshot.id}`,
    },
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });

  const stored = await storage.get(snapshot.id);
  expect(stored?.config?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("createAgent closes and rejects a provider session that cannot honor MCP servers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let sessionClosed = false;
  let promptStarted = false;

  class UnsupportedMcpSession extends TestAgentSession {
    override async run(): Promise<AgentRunResult> {
      promptStarted = true;
      return super.run();
    }

    override async startTurn(): Promise<{ turnId: string }> {
      promptStarted = true;
      return super.startTurn();
    }

    override async close(): Promise<void> {
      sessionClosed = true;
    }
  }

  class UnsupportedMcpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnsupportedMcpSession(config);
    }
  }

  const agentId = "00000000-0000-4000-8000-000000000107";
  const manager = new AgentManager({
    clients: { codex: new UnsupportedMcpClient() },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await expect(
      manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
          mcpServers: {
            hub: {
              type: "http",
              url: "http://127.0.0.1:3000/api/executions/test/mcp",
            },
          },
        },
        undefined,
        { workspaceId: undefined },
      ),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(sessionClosed).toBe(true);
    expect(promptStarted).toBe(false);
    expect(manager.getAgent(agentId)).toBeNull();
    expect(await storage.get(agentId)).toBeNull();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resumeAgentFromPersistence closes and rejects a session that cannot honor external MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const replacement = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });

  class UnsupportedResumeClient extends TestAgentClient {
    override async resumeSession(): Promise<AgentSession> {
      return replacement;
    }
  }

  const agentId = "00000000-0000-4000-8000-000000000108";
  const manager = new AgentManager({
    clients: { codex: new UnsupportedResumeClient() },
    registry: storage,
    logger,
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "persist-unsupported-mcp",
    metadata: { cwd: workdir },
  };

  try {
    await expect(
      manager.resumeAgentFromPersistence(
        handle,
        {
          cwd: workdir,
          mcpServers: {
            hub: { type: "http", url: "https://hub.test/mcp/executions/resume" },
          },
        },
        agentId,
      ),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(replacement.closed).toBe(true);
    expect(manager.getAgent(agentId)).toBeNull();
    expect(await storage.get(agentId)).toBeNull();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reloadAgentSession preserves the live session when its replacement cannot honor external MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const original = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });
  const replacement = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });

  class UnsupportedReloadClient extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return original;
    }

    override async resumeSession(): Promise<AgentSession> {
      return replacement;
    }
  }

  let paseoToolPolicy = { disabledTools: ["list_agents"] };
  const manager = new AgentManager({
    clients: { codex: new UnsupportedReloadClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    resolvePaseoToolPolicy: () => paseoToolPolicy,
  });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000109",
      { workspaceId: undefined },
    );
    paseoToolPolicy = { disabledTools: ["create_agent"] };

    await expect(
      manager.reloadAgentSession(created.id, {
        mcpServers: {
          hub: { type: "http", url: "https://hub.test/mcp/executions/reload" },
        },
      }),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(replacement.closed).toBe(false);
    expect(original.closed).toBe(false);
    expect(manager.getAgent(created.id)?.session).toBe(original);
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
    expect(manager.getPaseoToolPolicy(created.id)).toEqual({
      disabledTools: ["list_agents"],
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent passes native Paseo tools through launch context without internal MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const paseoTools: PaseoToolCatalog = {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("No tools registered in test catalog");
    },
  };

  class NativeToolsClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    lastConfig: AgentSessionConfig | null = null;
    lastLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastConfig = config;
      this.lastLaunchContext = launchContext;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new NativeToolsClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    paseoToolCatalogFactory: () => paseoTools,
    idFactory: () => "00000000-0000-4000-8000-000000000106",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastLaunchContext?.paseoTools).toBe(paseoTools);
  expect(client.lastConfig?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });

  const stored = await storage.get(snapshot.id);
  expect(stored?.config?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("createAgent allows best-effort internal MCP when the provider session reports no support", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    mcpAuthToken: "cap-token",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(manager.getMcpAuthToken()).toBe("cap-token");
  const token = manager.getMcpAuthToken(snapshot.id);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(token).not.toBe(manager.getMcpAuthToken("another-agent"));
  expect(client.lastConfig?.mcpServers?.paseo).toEqual({
    type: "http",
    url: `http://127.0.0.1:6767/mcp/agents?callerAgentId=${snapshot.id}`,
    headers: { Authorization: `Bearer ${token}` },
  });

  rmSync(workdir, { recursive: true, force: true });
});

test("uses each provider's current policy for new sessions and snapshots it by agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const policies = new Map<AgentProvider, { enabled?: boolean; disabledTools?: string[] }>([
    ["codex", { disabledTools: ["list_agents"] }],
    ["claude", { enabled: false }],
  ]);

  class CaptureClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    readonly launchContexts: AgentLaunchContext[] = [];
    readonly configs: AgentSessionConfig[] = [];

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.configs.push(config);
      if (launchContext) this.launchContexts.push(launchContext);
      return new TestAgentSession(config);
    }
  }

  const codex = new CaptureClient("codex");
  const claude = new CaptureClient("claude");
  const policyInputs: Array<{ callerAgentId?: string; paseoToolPolicy?: unknown }> = [];
  const paseoTools: PaseoToolCatalog = {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("No tools registered in test catalog");
    },
  };
  const manager = new AgentManager({
    clients: { codex, claude },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    resolvePaseoToolPolicy: (provider) => policies.get(provider),
    paseoToolCatalogFactory: async (context) => {
      policyInputs.push(context);
      return paseoTools;
    },
  });

  const codexAgent = await manager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000107",
    { workspaceId: undefined },
  );
  const claudeAgent = await manager.createAgent(
    { provider: "claude", cwd: workdir },
    "00000000-0000-4000-8000-000000000108",
    { workspaceId: undefined },
  );

  expect(policyInputs).toEqual([
    { callerAgentId: codexAgent.id, paseoToolPolicy: { disabledTools: ["list_agents"] } },
  ]);
  expect(codex.launchContexts[0]?.paseoTools).toBe(paseoTools);
  expect(claude.launchContexts[0]?.paseoTools).toBeUndefined();
  expect(codex.configs[0]?.mcpServers?.paseo).toBeUndefined();
  expect(claude.configs[0]?.mcpServers).toBeUndefined();
  expect(manager.getPaseoToolPolicy(codexAgent.id)).toEqual({
    disabledTools: ["list_agents"],
  });
  expect(manager.getPaseoToolPolicy(claudeAgent.id)).toEqual({ enabled: false });

  policies.set("codex", { disabledTools: ["create_agent"] });
  const nextCodexAgent = await manager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000111",
    { workspaceId: undefined },
  );

  expect(manager.getPaseoToolPolicy(codexAgent.id)).toEqual({
    disabledTools: ["list_agents"],
  });
  expect(manager.getPaseoToolPolicy(nextCodexAgent.id)).toEqual({
    disabledTools: ["create_agent"],
  });
  expect(policyInputs).toEqual([
    { callerAgentId: codexAgent.id, paseoToolPolicy: { disabledTools: ["list_agents"] } },
    {
      callerAgentId: nextCodexAgent.id,
      paseoToolPolicy: { disabledTools: ["create_agent"] },
    },
  ]);

  await manager.archiveAgent(claudeAgent.id);
  expect(manager.getPaseoToolPolicy(claudeAgent.id)).toBeUndefined();

  rmSync(workdir, { recursive: true, force: true });
});

test("keeps the global Paseo-tools gate outside provider policy and MCP injection", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class McpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }

  const enabledClient = new McpClient();
  const enabledManager = new AgentManager({
    clients: { codex: enabledClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    resolvePaseoToolPolicy: () => ({ disabledTools: ["list_agents"] }),
  });
  const enabledAgent = await enabledManager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000109",
    { workspaceId: undefined },
  );

  expect(enabledClient.lastConfig?.mcpServers?.paseo).toEqual({
    type: "http",
    url: `http://127.0.0.1:6767/mcp/agents?callerAgentId=${enabledAgent.id}`,
  });

  const disabledClient = new McpClient();
  let catalogFactoryCalls = 0;
  const disabledManager = new AgentManager({
    clients: { codex: disabledClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    paseoToolsEnabled: false,
    resolvePaseoToolPolicy: () => ({ enabled: true }),
    paseoToolCatalogFactory: () => {
      catalogFactoryCalls += 1;
      return paseoTools;
    },
  });
  const disabledAgent = await disabledManager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000110",
    { workspaceId: undefined },
  );

  expect(disabledClient.lastConfig?.mcpServers).toBeUndefined();
  expect(catalogFactoryCalls).toBe(0);
  expect(disabledManager.getPaseoToolPolicy(disabledAgent.id)).toEqual({ enabled: false });

  rmSync(workdir, { recursive: true, force: true });
});

test("resumeAgentFromPersistence replaces stored internal paseo MCP with current runtime URL", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new McpCapableTestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6768/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000105",
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "session-123",
    metadata: {
      cwd: workdir,
    },
  };

  const snapshot = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    mcpServers: {
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=stale-agent",
      },
      custom: {
        type: "stdio",
        command: "custom-mcp",
      },
    },
  });

  expect(client.resumeOverrides[0]?.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: `http://127.0.0.1:6768/mcp/agents?callerAgentId=${snapshot.id}`,
    },
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("resumeAgentFromPersistence drops stored internal paseo MCP when runtime injection is disabled", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "session-123",
    metadata: {
      cwd: workdir,
    },
  };

  const snapshot = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    mcpServers: {
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=stale-agent",
      },
    },
  });

  expect(client.resumeOverrides[0]?.mcpServers).toBeUndefined();
  expect(snapshot.config.mcpServers).toBeUndefined();
});

test("createAgent preserves a user-provided paseo MCP config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        paseo: {
          type: "http",
          url: "https://example.com/custom-paseo",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: "https://example.com/custom-paseo",
    },
  });
  expect(client.lastConfig?.mcpServers).toEqual(snapshot.config.mcpServers);
});

test("createAgent fails when cwd does not exist", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: join(workdir, "does-not-exist"),
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Working directory does not exist");
});

test("createAgent reports configured providers when provider is unknown", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "missing-provider",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Unknown provider 'missing-provider'. Configured providers: codex.");
});

test("createAgent reports available providers when selected provider is unavailable", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class UnavailableCodexClient extends TestAgentClient {
    override async isAvailable(): Promise<boolean> {
      return false;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new UnavailableCodexClient(),
      claude: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow(
    "Provider 'codex' is not available. Available providers: claude. Use one of those providers, or install/configure 'codex'.",
  );
});

test("createAgent rejects a disabled provider without creating a session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DisabledCodexClient extends TestAgentClient {
    createSessionCalls = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }

  const disabledClient = new DisabledCodexClient();
  const providerDefinitions = {
    codex: {
      enabled: false,
    },
  } satisfies Partial<Record<AgentProvider, Pick<ProviderDefinition, "enabled">>>;
  const manager = new AgentManager({
    clients: {
      codex: disabledClient,
    },
    providerDefinitions,
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Provider 'codex' is disabled");
  expect(disabledClient.createSessionCalls).toBe(0);
  expect(await storage.listAll()).toHaveLength(0);
});

test("updateProviderRegistry re-enables a previously disabled provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: {
      codex: { enabled: false },
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Provider 'codex' is disabled");

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: client },
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(snapshot.config.provider).toBe("codex");
});

test("updateProviderRegistry disables a previously enabled provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: {
      codex: { enabled: true },
    },
    registry: storage,
    logger,
  });

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: false } },
    clients: { codex: client },
  });

  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Provider 'codex' is disabled");
});

test("updateProviderRegistry registers a previously unknown provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {},
    providerDefinitions: {},
    registry: storage,
    logger,
  });

  expect(manager.getRegisteredProviderIds()).not.toContain("codex");

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: new TestAgentClient() },
  });

  expect(manager.getRegisteredProviderIds()).toContain("codex");
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(snapshot.config.provider).toBe("codex");
});

test("updateProviderRegistry removes providers omitted from the next registry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const removedProvider = "zai-claude" as AgentProvider;
  class RemovedProviderClient extends TestAgentClient {
    createSessionCalls = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }

  const removedClient = new RemovedProviderClient();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient(), [removedProvider]: removedClient },
    providerDefinitions: {
      codex: { enabled: true },
      [removedProvider]: { enabled: true },
    },
    registry: storage,
    logger,
  });

  expect(manager.getRegisteredProviderIds()).toContain(removedProvider);

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: new TestAgentClient() },
  });

  expect(manager.getRegisteredProviderIds()).not.toContain(removedProvider);
  await expect(
    manager.createAgent({ provider: removedProvider, cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Unknown provider 'zai-claude'");
  expect(removedClient.createSessionCalls).toBe(0);
});

test("retires loaded agents when their plugin provider is replaced", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-plugin-provider-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class OriginalPluginClient extends TestAgentClient {
    session: CloseRecordingTestAgentSession | null = null;

    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new CloseRecordingTestAgentSession(config);
      session.describePersistence = () => ({
        provider,
        sessionId: "plugin-session",
      });
      this.session = session;
      return session;
    }
  }

  const original = new OriginalPluginClient();
  const replacement = new TestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: original },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
      retiredProviders: [provider],
    });

    await manager.waitForAgentClose(created.id);
    expect(original.session?.closed).toBe(true);
    expect(manager.getAgent(created.id)).toBeNull();

    const resumed = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(resumed.id).toBe(created.id);
    expect(replacement.resumeOverrides).toEqual([
      expect.objectContaining({ cwd: workdir, provider }),
    ]);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a prompt after provider replacement reopens the stale session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-prompt-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class StalePluginSession extends CloseRecordingTestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new StaleProviderSessionError("stale-bridge");
    }
  }

  class StalePluginClient extends TestAgentClient {
    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new StalePluginSession(config);
      session.describePersistence = () => ({
        provider,
        sessionId: "plugin-session",
      });
      return session;
    }
  }

  const staleClient = new StalePluginClient();
  const replacement = new ResumeTrackingTestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: staleClient },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
    });

    const dispatch = await startAgentRun(manager, created.id, "continue after reload", logger, {
      runOptions: { clientMessageId: "stale-session-retry" },
    });
    expect(dispatch.disposition).toBe("turn_started");
    await replacement.waitForRetryStart();
    const result = await manager.waitForAgentEvent(created.id);
    expect(result.status).toBe("idle");
    expect(replacement.resumeOverrides).toHaveLength(1);
    const timeline = manager.getTimeline(created.id);
    expect(timeline.filter((item) => item.type === "user_message")).toMatchObject([
      { text: "continue after reload", clientMessageId: "stale-session-retry" },
    ]);
    expect(
      timeline.some(
        (item) => item.type === "assistant_message" && item.text.includes("[System Error]"),
      ),
    ).toBe(false);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a replacement prompt recovers when the retired session fails to start", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-replacement-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class StaleReplacementSession extends TestAgentSession {
    private starts = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.starts += 1;
      if (this.starts > 1) throw new StaleProviderSessionError("stale-bridge");
      return { turnId: "initial-turn" };
    }

    override async interrupt(): Promise<void> {
      if (this.starts > 1) throw new StaleProviderSessionError("stale-bridge");
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "initial-turn",
      });
    }
  }

  class StaleReplacementClient extends TestAgentClient {
    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new StaleReplacementSession(config);
      session.describePersistence = () => ({ provider, sessionId: "plugin-session" });
      return session;
    }
  }

  const replacement = new ResumeTrackingTestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: new StaleReplacementClient() },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 20 },
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    const initial = manager.streamAgent(created.id, "initial");
    void drainAsyncGenerator(initial);
    await manager.waitForAgentRunStart(created.id);

    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
    });

    const dispatch = await startAgentRun(manager, created.id, "replacement", logger, {
      replaceRunning: true,
    });
    expect(dispatch.disposition).toBe("turn_started");
    await replacement.waitForRetryStart();
    const result = await manager.waitForAgentEvent(created.id);
    expect(result.status).toBe("idle");
    expect(replacement.resumeOverrides).toHaveLength(1);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent passes explicit model strings through to the provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class CaptureModelClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }
  const client = new CaptureModelClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "not-a-real-model",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastConfig?.model).toBe("not-a-real-model");
});

test("resumeAgentFromPersistence keeps metadata config, applies overrides, and passes launch env", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-resume-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ResumeCaptureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    lastResumeOverrides: Partial<AgentSessionConfig> | undefined;
    lastResumeLaunchContext: AgentLaunchContext | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TestAgentSession(config);
    }

    async fetchCatalog() {
      return {
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
            isDefault: true,
          },
        ],
        modes: [],
      };
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastResumeOverrides = overrides;
      this.lastResumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new McpCapableTestAgentSession(merged);
    }
  }

  const client = new ResumeCaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000106",
  });

  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "resume-session-1",
    metadata: {
      provider: "codex",
      cwd: workdir,
      systemPrompt: "old prompt",
      mcpServers: {
        legacy: {
          type: "stdio",
          command: "legacy-bridge",
          args: ["/tmp/legacy.sock"],
        },
      },
    },
  };

  const resumed = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    systemPrompt: "new prompt",
    mcpServers: {
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
      },
    },
  });

  expect(resumed.config.systemPrompt).toBe("new prompt");
  expect(resumed.config.mcpServers).toEqual({
    paseo: {
      type: "stdio",
      command: "node",
      args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
    },
  });
  expect(client.lastResumeOverrides).toMatchObject({
    model: "gpt-5.4",
    systemPrompt: "new prompt",
    mcpServers: {
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
      },
    },
  });
  expect(client.lastResumeOverrides).not.toHaveProperty("modeId");
  expect(client.lastResumeLaunchContext).toEqual({
    agentId: resumed.id,
    env: {
      PASEO_AGENT_ID: resumed.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test("importProviderSession reports the defaults the session launched with, not defaults edited during the import", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-options-"));
  let tier = "default";
  class ImportClient extends TestAgentClient {
    effectiveOptions(own: ProviderOptions | undefined): ProviderOptions {
      return { service_tier: tier, ...own };
    }

    async importSession(input: ImportProviderSessionInput) {
      // The user edits the default in config.json after the provider has launched.
      tier = "fast";
      return {
        session: new TestAgentSession({ provider: "codex", cwd: workdir }),
        config: { provider: "codex" as const, cwd: workdir },
        persistence: {
          provider: "codex" as const,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
          metadata: { provider: "codex", cwd: workdir },
        },
        timeline: [],
      };
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ImportClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });

  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "thread-selected",
    cwd: workdir,
    workspaceId: "ws-imported",
  });

  expect(imported.effectiveOptions).toEqual({ service_tier: "default" });
});

test("importProviderSession preserves the native model instead of applying the new-session default", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-model-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const nativeModel = "native-selected-model";

  class ImportClient extends TestAgentClient {
    importConfig: AgentSessionConfig | undefined;

    async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
      this.importConfig = context.config;
      // A resumable provider applies explicit selections but otherwise retains its model.
      const session = new TestAgentSession({
        ...context.config,
        model: context.config.model ?? nativeModel,
      });
      return {
        session,
        config: context.storedConfig,
        persistence: { provider: this.provider, sessionId: input.providerHandleId },
        timeline: [],
      };
    }
  }

  const client = new ImportClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "native-session",
    cwd: workdir,
    workspaceId: "import-model",
  });
  await manager.flush();

  expect(imported.runtimeInfo?.model).toBe(nativeModel);
  expect(imported.config.model).toBe(nativeModel);
  expect(client.importConfig?.model).toBeUndefined();
  expect((await storage.get(imported.id))?.config.model).toBe(nativeModel);

  await manager.reloadAgentSession(imported.id);
  expect(client.resumeOverrides.at(-1)?.model).toBe(nativeModel);
  await manager.getAgent(imported.id)?.session?.close();
});

test("importProviderSession imports the selected session without listing and publishes ready state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-session-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const events: AgentManagerEvent[] = [];

  class ImportClient extends TestAgentClient {
    listCalls = 0;
    importInput: unknown = null;
    importLaunchContext: AgentLaunchContext | undefined;
    importConfig: AgentSessionConfig | undefined;

    async listImportableSessions() {
      this.listCalls += 1;
      return [];
    }

    async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
      this.importInput = input;
      this.importLaunchContext = context.launchContext;
      this.importConfig = context.config;
      return {
        session,
        config: { provider: "codex" as const, cwd: workdir },
        persistence: {
          provider: "codex" as const,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
          metadata: { provider: "codex", cwd: workdir },
        },
        timeline: [
          {
            item: { type: "user_message" as const, text: "Trace provider imports" },
            timestamp: "2026-01-02T00:00:00.000Z",
          },
          {
            item: { type: "assistant_message" as const, text: "Done" },
            timestamp: "2026-01-02T00:00:01.000Z",
          },
          {
            item: {
              type: "tool_call" as const,
              callId: "large-shell-result",
              name: "shell",
              status: "completed" as const,
              error: null,
              detail: {
                type: "shell" as const,
                command: "print output",
                output: "x".repeat(1024 * 1024),
                exitCode: 0,
              },
            },
            timestamp: "2026-01-02T00:00:02.000Z",
          },
        ],
        providerSubagentEvents: [
          {
            type: "provider_subagent" as const,
            provider: "codex" as const,
            event: {
              type: "upsert" as const,
              id: "thread-child",
              title: "Imported child",
              status: "completed" as const,
            },
          },
          {
            type: "provider_subagent" as const,
            provider: "codex" as const,
            event: {
              type: "timeline" as const,
              id: "thread-child",
              item: { type: "assistant_message" as const, text: "Child result" },
            },
          },
        ],
      };
    }
  }

  const client = new ImportClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mainControlAppendSystemPrompt: "Main Control only",
  });
  manager.subscribe((event) => events.push(event), { replayState: false });

  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "thread-selected",
    cwd: workdir,
    workspaceId: "ws-imported",
  });

  expect(client.listCalls).toBe(0);
  expect(client.importInput).toEqual({ providerHandleId: "thread-selected", cwd: workdir });
  expect(client.importConfig?.daemonAppendSystemPrompt).toBeUndefined();
  expect(client.importLaunchContext).toEqual({
    agentId: imported.id,
    env: {
      PASEO_AGENT_ID: imported.id,
      PASEO_AGENT_CWD: workdir,
      PASEO_WORKSPACE_ID: "ws-imported",
    },
  });
  expect(imported.lifecycle).toBe("idle");
  expect(imported.historyPrimed).toBe(true);
  expect(manager.getTimeline(imported.id)).toEqual([
    { type: "user_message", text: "Trace provider imports" },
    { type: "assistant_message", text: "Done" },
    limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "large-shell-result",
      name: "shell",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "print output",
        output: "x".repeat(1024 * 1024),
        exitCode: 0,
      },
    }),
  ]);
  expect(manager.listProviderSubagents(imported.id)).toEqual([
    expect.objectContaining({ id: "thread-child", title: "Imported child", status: "completed" }),
  ]);
  expect(manager.fetchProviderSubagentTimeline(imported.id, "thread-child").rows).toEqual([
    expect.objectContaining({ item: { type: "assistant_message", text: "Child result" } }),
  ]);
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({
    type: "agent_state",
    agent: {
      id: imported.id,
      lifecycle: "idle",
      persistence: { nativeHandle: "thread-selected" },
    },
  });
  expect((await storage.get(imported.id))?.title).toBe("Trace provider imports");
  expect((await storage.get(imported.id))?.mainControlSystemPrompt).toBeUndefined();
});

test("reloadAgentSession passes daemon launch env through the provider launch context", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-context-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ReloadCaptureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    lastCreateLaunchContext: AgentLaunchContext | undefined;
    lastResumeLaunchContext: AgentLaunchContext | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastCreateLaunchContext = launchContext;
      return new TestAgentSession(config);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastResumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new TestAgentSession(merged);
    }
  }

  const client = new ReloadCaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000108",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastCreateLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });

  await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "reloaded prompt",
  });

  expect(client.lastResumeLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test("reloadAgentSession preserves timeline and does not force history replay", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class HistoryProbeSession extends TestAgentSession {
    constructor(
      config: AgentSessionConfig,
      private readonly historyText: string | null,
    ) {
      super(config);
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      if (!this.historyText) {
        return;
      }
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: this.historyText },
      };
    }
  }

  class HistoryProbeClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistoryProbeSession(config, null);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new HistoryProbeSession(merged, "history replay from provider");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new HistoryProbeClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "keep this timeline in memory",
  });
  await manager.hydrateTimelineFromProvider(snapshot.id);
  const beforeReload = manager.getTimeline(snapshot.id);
  expect(beforeReload).toHaveLength(1);

  await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "reloaded prompt",
  });
  const afterReload = manager.getTimeline(snapshot.id);
  expect(afterReload).toEqual(beforeReload);

  // If reload resets historyPrimed, this would replay provider history and append another item.
  await manager.hydrateTimelineFromProvider(snapshot.id);
  const afterHydrate = manager.getTimeline(snapshot.id);
  expect(afterHydrate).toEqual(beforeReload);
});

test("reloadAgentSession clears provider children before rehydrating from disk", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class ProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new TestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000116",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "stale-child", title: "Stale child", status: "running" },
  });
  await vi.waitFor(() => expect(manager.listProviderSubagents(snapshot.id)).toHaveLength(1));

  await manager.reloadAgentSession(snapshot.id, undefined, { rehydrateFromDisk: true });

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([]);
});

test("reloadAgentSession terminalizes running provider children when preserving history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-hot-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class ProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new TestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000119",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "running-child", title: "Running child", status: "running" },
  });
  await vi.waitFor(() => expect(manager.listProviderSubagents(snapshot.id)).toHaveLength(1));

  await manager.reloadAgentSession(snapshot.id);

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([
    expect.objectContaining({ id: "running-child", status: "canceled" }),
  ]);
});

test("hydrateTimelineFromProvider restores and broadcasts provider children from session history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-history-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ProviderChildHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "provider_subagent",
        provider: "codex",
        event: {
          type: "upsert",
          id: "restored-child",
          title: "Restored child",
          status: "completed",
        },
      };
    }
  }
  class ProviderChildHistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ProviderChildHistorySession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildHistoryClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000117",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), {
    agentId: snapshot.id,
    replayState: false,
  });

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true, broadcast: true });

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([
    expect.objectContaining({
      id: "restored-child",
      parentAgentId: snapshot.id,
      title: "Restored child",
      status: "completed",
    }),
  ]);
  expect(manager.listProviderSubagentActivity()).toEqual([
    expect.objectContaining({
      id: "restored-child",
      parentAgentId: snapshot.id,
    }),
  ]);
  expect(events).toContainEqual({
    type: "provider_subagent",
    event: {
      type: "upsert",
      subagent: expect.objectContaining({
        id: "restored-child",
        parentAgentId: snapshot.id,
      }),
    },
  });
});

test("force provider hydration removes children absent from current history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-force-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let session: TestAgentSession | null = null;
  class ProviderChildForceClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      session = new TestAgentSession(config);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildForceClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000118",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  session?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "removed-by-rewind", status: "completed" },
  });
  await vi.waitFor(() => expect(manager.listProviderSubagents(snapshot.id)).toHaveLength(1));
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), {
    agentId: snapshot.id,
    replayState: false,
  });

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true, broadcast: true });

  expect(manager.listProviderSubagents(snapshot.id)).toEqual([]);
  expect(events).toContainEqual({
    type: "provider_subagent",
    event: {
      type: "remove",
      parentAgentId: snapshot.id,
      subagentId: "removed-by-rewind",
    },
  });
});

test("reloadAgentSession preserves current title when config title is unset", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-title-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.setTitle(snapshot.id, "Generated title");

  const beforeReload = await storage.get(snapshot.id);
  expect(beforeReload?.title).toBe("Generated title");
  expect(beforeReload?.config?.title).toBeUndefined();

  await manager.reloadAgentSession(snapshot.id);

  const afterReload = await storage.get(snapshot.id);
  expect(afterReload?.title).toBe("Generated title");
  expect(afterReload?.config?.title).toBeUndefined();
});

test("setTitle bumps updatedAt and persists title in the same snapshot write", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-set-title-updated-at-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000127",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const before = await storage.get(snapshot.id);
  expect(before).not.toBeNull();

  await manager.setTitle(snapshot.id, "Generated title");

  const after = await storage.get(snapshot.id);
  expect(after?.title).toBe("Generated title");
  expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));

  const live = manager.getAgent(snapshot.id);
  expect(live).not.toBeNull();
  expect(live!.updatedAt.getTime()).toBeGreaterThan(Date.parse(before!.updatedAt));
});

test("updateAgentMetadata bumps updatedAt for stored agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stored-metadata-updated-at-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000128",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(snapshot.id);

  const closed = await storage.get(snapshot.id);
  expect(closed).not.toBeNull();
  const before = { ...closed!, labels: { surface: "mobile" } };
  await storage.upsert(before);
  expect(manager.getAgent(snapshot.id)).toBeNull();

  const upsertSpy = vi.spyOn(storage, "upsert");

  await manager.updateAgentMetadata(snapshot.id, {
    title: "Stored title",
    labels: { role: "worker" },
  });

  expect(upsertSpy).toHaveBeenCalledTimes(1);
  const after = await storage.get(snapshot.id);
  expect(after?.title).toBe("Stored title");
  expect(after?.labels).toEqual({ surface: "mobile", role: "worker" });
  expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));
});

test("persists live mode, model, and thinking changes without an external snapshot subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-persist-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class ModelClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new (class extends TestAgentSession {
        async setModel(model: string | null) {
          return { model };
        }
      })(config);
    }
  }
  const manager = new AgentManager({
    clients: {
      codex: new ModelClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
      model: "gpt-5.2-codex",
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentMode(snapshot.id, "build");
  await manager.setAgentModel(snapshot.id, "gpt-5.4");
  await manager.setAgentThinkingOption(snapshot.id, "high");
  await manager.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted).not.toBeNull();
  expect(persisted?.lastModeId).toBe("build");
  expect(persisted?.config?.model).toBe("gpt-5.4");
  expect(persisted?.config?.thinkingOptionId).toBe("high");
  expect(persisted?.runtimeInfo?.modeId).toBe("build");
  expect(persisted?.runtimeInfo?.model).toBe("gpt-5.4");
});

test("model changes persist the resolved thinking and fresh provider handle before another turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-model-selection-"));
  class ModelSession extends TestAgentSession {
    selection = { model: "source", thinkingOptionId: "medium" as string | undefined };
    async setModel(model: string | null) {
      this.selection = { model: model ?? "default", thinkingOptionId: undefined };
      this.pushEvent({
        type: "thinking_option_changed",
        provider: "codex",
        thinkingOptionId: null,
      });
    }
    override async getRuntimeInfo() {
      return { ...(await super.getRuntimeInfo()), ...this.selection };
    }
    describePersistence() {
      return { provider: "codex" as const, sessionId: this.id, metadata: { ...this.selection } };
    }
  }
  class ModelClient extends TestAgentClient {
    async createSession(config: AgentSessionConfig) {
      return new ModelSession(config);
    }
  }
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new ModelClient() },
    registry: storage,
    logger,
  });
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "source", thinkingOptionId: "medium" },
      undefined,
      { workspaceId: undefined },
    );
    await manager.setAgentModel(agent.id, "target");
    await manager.flush();
    const stored = await storage.get(agent.id);
    expect(stored?.config?.model).toBe("target");
    expect(stored?.config?.thinkingOptionId).toBeUndefined();
    expect(stored?.persistence?.metadata?.model).toBe("target");
    expect(stored?.persistence?.metadata?.thinkingOptionId).toBeUndefined();
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("later explicit config mutations win over events emitted by earlier mutations", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-config-mutation-order-"));
  class ConfigMutationSession extends TestAgentSession {
    async setModel(): Promise<void> {
      this.pushEvent({
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "model changed" },
      });
      this.pushEvent({
        type: "thinking_option_changed",
        provider: "codex",
        thinkingOptionId: "low",
      });
    }

    async setThinkingOption(): Promise<void> {}
  }
  class ConfigMutationClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ConfigMutationSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ConfigMutationClient() },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.2-codex",
      thinkingOptionId: "off",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentModel(snapshot.id, "gpt-5.4");
  await manager.setAgentThinkingOption(snapshot.id, "high");
  await manager.flush();

  expect(manager.getAgent(snapshot.id)?.config.thinkingOptionId).toBe("high");
});

test("a running agent's model and thinking option changes reach the session unchecked", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-selection-unchecked-"));
  const received: Array<[string, string | null]> = [];
  class RecordingSession extends TestAgentSession {
    async setModel(modelId: string | null): Promise<void> {
      received.push(["model", modelId]);
    }
    async setThinkingOption(thinkingOptionId: string | null): Promise<null> {
      received.push(["thinking", thinkingOptionId]);
      return null;
    }
  }
  class RecordingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new RecordingSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new RecordingClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent(
    { provider: "codex", cwd: workdir, model: "gpt-5.4" },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentModel(snapshot.id, "not-in-any-catalog");
  await manager.setAgentThinkingOption(snapshot.id, "not-a-level");

  expect(received).toEqual([
    ["model", "not-in-any-catalog"],
    ["thinking", "not-a-level"],
  ]);
  expect(manager.getAgent(snapshot.id)?.config.model).toBe("not-in-any-catalog");
});

test.each([
  { requested: "unavailable", effective: "source" },
  { requested: "alias", effective: "canonical" },
  { requested: null, effective: null },
])(
  "setAgentModel stores effective selections and preserves resets for $requested",
  async ({ requested, effective }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-effective-model-"));
    class SelectingSession extends TestAgentSession {
      private model: string | null = "source";

      async setModel(model: string | null) {
        if (model && model !== "unavailable") this.model = model === "alias" ? "canonical" : model;
        return { model: this.model };
      }

      override async getRuntimeInfo() {
        return { ...(await super.getRuntimeInfo()), model: this.model };
      }
    }
    class SelectingClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        return new SelectingSession(config);
      }
    }
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: { codex: new SelectingClient() },
      registry: storage,
      logger,
    });
    try {
      const snapshot = await manager.createAgent(
        { provider: "codex", cwd: workdir, model: "source" },
        undefined,
        { workspaceId: undefined },
      );
      await manager.setAgentModel(snapshot.id, requested);
      await manager.flush();

      expect(manager.getAgent(snapshot.id)?.config.model).toBe(effective ?? undefined);
      expect(manager.getAgent(snapshot.id)?.runtimeInfo?.model).toBe(effective);
      const persisted = await storage.get(snapshot.id);
      expect(persisted?.config?.model).toBe(effective ?? undefined);
      expect(persisted?.runtimeInfo?.model).toBe(effective);

      await manager.setAgentModel(snapshot.id, "target");
      expect(manager.getAgent(snapshot.id)?.config.model).toBe("target");
      expect(manager.getAgent(snapshot.id)?.runtimeInfo?.model).toBe("target");
    } finally {
      for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("setAgentThinkingOption adopts the session's effective clamped level", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-thinking-clamp-"));
  class ClampingSession extends TestAgentSession {
    async setThinkingOption(): Promise<void> {}

    override async getRuntimeInfo() {
      return {
        ...(await super.getRuntimeInfo()),
        thinkingOptionId: "high",
      };
    }
  }
  class ClampingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ClampingSession(config);
    }
  }

  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new ClampingClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setAgentThinkingOption(snapshot.id, "medium");
  await manager.flush();

  const agent = manager.getAgent(snapshot.id);
  expect(agent?.config.thinkingOptionId).toBe("high");
  expect(agent?.runtimeInfo?.thinkingOptionId).toBe("high");
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.thinkingOptionId).toBe("high");
});

test("setAgentThinkingOption surfaces a failed state read and keeps the previous level", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-thinking-read-failure-"));
  class UnreadableStateSession extends TestAgentSession {
    async setThinkingOption(): Promise<void> {}

    override async getRuntimeInfo(): Promise<never> {
      throw new Error("state unavailable");
    }
  }
  class UnreadableStateClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnreadableStateSession(config);
    }
  }

  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new UnreadableStateClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.setAgentThinkingOption(snapshot.id, "medium")).rejects.toThrow(
    "state unavailable",
  );
  await manager.flush();

  expect(manager.getAgent(snapshot.id)?.config.thinkingOptionId).toBe("low");
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.thinkingOptionId).toBe("low");
});

test("session config drift events update state through the stream channel", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-session-config-events-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;
  class ConfigEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ConfigEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
      model: "gpt-5.2-codex",
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );
  const streams: AgentStreamEvent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") {
        streams.push(event.event);
      }
    },
    { agentId: snapshot.id, replayState: false },
  );

  capturedSession?.pushEvent({
    type: "mode_changed",
    provider: "codex",
    currentModeId: "build",
    availableModes: [
      { id: "plan", label: "Plan" },
      { id: "build", label: "Build" },
    ],
  });
  capturedSession?.pushEvent({
    type: "model_changed",
    provider: "codex",
    runtimeInfo: {
      provider: "codex",
      sessionId: capturedSession.id,
      model: "gpt-5.4",
      modeId: "build",
      thinkingOptionId: "low",
    },
  });
  capturedSession?.pushEvent({
    type: "thinking_option_changed",
    provider: "codex",
    thinkingOptionId: "high",
  });
  await manager.flush();

  const agent = manager.getAgent(snapshot.id);
  expect(agent?.currentModeId).toBe("build");
  expect(agent?.config.modeId).toBe("build");
  expect(agent?.config.thinkingOptionId).toBe("high");
  expect(agent?.availableModes).toEqual([
    { id: "plan", label: "Plan" },
    { id: "build", label: "Build" },
  ]);
  expect(agent?.runtimeInfo).toMatchObject({
    model: "gpt-5.4",
    modeId: "build",
    thinkingOptionId: "high",
  });
  expect(streams.map((event) => event.type)).toEqual([]);

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastModeId).toBe("build");
  expect(persisted?.config?.modeId).toBe("build");
});

test("setLabels merges and persists labels", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-set-labels-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Label test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setLabels(snapshot.id, { surface: "mobile" });
  await manager.setLabels(snapshot.id, { phase: "1a" });

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.labels).toEqual({
    surface: "mobile",
    phase: "1a",
  });
});

test("reopening a closed agent keeps metadata saved while the loader was reading its record", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-metadata-reopen-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Metadata reopen" },
    undefined,
    { workspaceId: undefined, metadata: { first: 1 } },
  );
  const agentId = created.id;
  await manager.closeAgent(agentId);

  // The loader reads the record, then a setMetadata is queued before its resume runs.
  const readByLoader = await storage.get(agentId);
  const saved = manager.setMetadata(agentId, { second: 2 });
  const reopened = manager.resumeAgentFromPersistence(
    { provider: "codex", sessionId: "session-metadata", metadata: { cwd: workdir } },
    { cwd: workdir },
    agentId,
    { metadata: readByLoader?.metadata },
  );

  expect(await saved).toEqual({ first: 1, second: 2 });
  expect((await reopened).metadata).toEqual({ first: 1, second: 2 });
  expect((await storage.get(agentId))?.metadata).toEqual({ first: 1, second: 2 });
});

test("detachAgent removes relationship lifecycle labels from a live agent and emits state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-live-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    {
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [PARENT_SERVER_ID_LABEL]: "other-host",
        [REMOTE_HIERARCHY_DEPTH_LABEL]: "1",
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
        team: "infra",
      },
      workspaceId: undefined,
    },
  );
  const emittedLabels: Array<Record<string, string>> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === child.id) {
        emittedLabels.push(event.agent.labels);
      }
    },
    { agentId: child.id, replayState: false },
  );

  const result = await manager.detachAgent(child.id);
  await manager.flush();
  unsubscribe();

  expect(result.previousParentAgentId).toBe(parent.id);
  expect(result.live).toBe(true);
  expect(result.record.labels).toEqual({ team: "infra" });
  expect(manager.getAgent(child.id)?.labels).toEqual({ team: "infra" });
  expect((await storage.get(child.id))?.labels).toEqual({ team: "infra" });
  expect(emittedLabels).toContainEqual({ team: "infra" });
});

test("OpenCode Main Control preserves provider defaults and accepts option updates", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-opencode-main-"));
  const applyOptions = vi.fn(async (_options: ProviderOptions) => {});
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return Object.assign(await super.createSession(config), { applyOptions });
    }

    effectiveOptions(own?: ProviderOptions) {
      return mergeProviderOptions({ auto_accept: true, permission: "allow" }, own);
    }
  })("opencode");
  const manager = new AgentManager({
    clients: { opencode: client },
    logger,
    registry: new AgentStorage(join(workdir, "agents"), logger),
  });
  onTestFinished(async () => {
    await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "opencode", cwd: workdir }, undefined, {
    workspaceId: "workspace",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  expect(client.createdConfigs.at(-1)?.providerOptions).toBeUndefined();
  expect(manager.getAgent(agent.id)?.effectiveOptions).toMatchObject({
    auto_accept: true,
    permission: "allow",
  });
  await manager.setAgentOptions(agent.id, { auto_accept: false });
  expect(applyOptions).toHaveBeenCalledWith({ auto_accept: false });
  expect(manager.getAgent(agent.id)?.config.providerOptions).toEqual({ auto_accept: false });
  await expect(
    manager.updateAgentMetadata(agent.id, {
      labels: { [PARENT_SERVER_ID_LABEL]: "forged" },
    }),
  ).rejects.toThrow("Change agent hierarchy");
  await manager.updateAgentMetadata(agent.id, {
    labels: { [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true" },
  });
  expect(manager.getAgent(agent.id)?.labels[DESKTOP_OPEN_AGENT_TAB_LABEL]).toBe("true");
});

test.each(["Original instructions", "", undefined])(
  "failed promotion restores the Main Control snapshot %j and unarchive keeps the existing main",
  async (originalPrompt) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-main-rollback-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new TestAgentClient();
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    onTestFinished(async () => {
      await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
      rmSync(workdir, { recursive: true, force: true });
    });
    const create = (title: string) =>
      manager.createAgent(
        { provider: "codex", cwd: workdir, title, modeId: "workspace-write" },
        undefined,
        { workspaceId: "workspace" },
      );
    const old = await create("Old");
    const next = await create("Next");
    await manager.closeAgent(old.id);
    await manager.closeAgent(next.id);
    manager.setMainControlAppendSystemPrompt(originalPrompt ?? "");
    const oldMain = await manager.setAgentMainControl(old.id, true);
    const isLegacy = originalPrompt === undefined;
    if (isLegacy) {
      await storage.upsert({
        ...oldMain.record,
        labels: { ...oldMain.record.labels, [MAIN_PRIOR_MODE_ID_LABEL]: "workspace-write" },
        config: { ...oldMain.record.config, modeId: "read-only" },
        lastModeId: "read-only",
        mainControlSystemPrompt: undefined,
      });
    }
    manager.setMainControlAppendSystemPrompt("Updated instructions");
    const upsert = storage.upsert.bind(storage);
    const failPromotion = vi.spyOn(storage, "upsert").mockImplementation(async (record) => {
      if (record.id === next.id && record.labels[WORKSPACE_ROLE_LABEL] === WORKSPACE_MAIN_ROLE) {
        throw new Error("Promotion failed");
      }
      await upsert(record);
    });
    try {
      await expect(manager.setAgentMainControl(next.id, true)).rejects.toThrow("Promotion failed");
    } finally {
      failPromotion.mockRestore();
    }
    expect(await storage.get(old.id)).toMatchObject({
      labels: isLegacy
        ? {
            [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE,
            [MAIN_PRIOR_MODE_ID_LABEL]: "workspace-write",
          }
        : { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
      lastModeId: isLegacy ? "read-only" : "workspace-write",
    });
    expect((await storage.get(old.id))?.mainControlSystemPrompt).toBe(originalPrompt);
    await manager.archiveSnapshot(old.id, new Date().toISOString());
    await manager.setAgentMainControl(next.id, true);
    await expect(manager.unarchiveSnapshot(old.id)).resolves.toBe(true);
    expect((await storage.get(old.id))?.labels).not.toHaveProperty(WORKSPACE_ROLE_LABEL);
    expect((await storage.get(old.id))?.mainControlSystemPrompt).toBeUndefined();
    expect(await storage.get(old.id)).toMatchObject({
      archivedAt: null,
      lastModeId: "workspace-write",
    });
    expect((await storage.get(next.id))?.labels[WORKSPACE_ROLE_LABEL]).toBe(WORKSPACE_MAIN_ROLE);
    expect((await storage.get(next.id))?.mainControlSystemPrompt).toBe("Updated instructions");
  },
);

test("cold reporting migration uses the child's own submitted human input and preserves concurrent labels", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reporting-"));
  const storagePath = join(workdir, "agents");
  const timeline = new RecordingTimelineStore();
  const open = () => {
    const registry = new AgentStorage(storagePath, logger);
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry,
      durableTimelineStore: timeline,
      logger,
    });
    return { manager, registry };
  };
  const first = open();
  const second = open();
  const close = (manager: AgentManager) =>
    Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
  onTestFinished(async () => {
    await close(second.manager);
    await close(first.manager);
    rmSync(workdir, { recursive: true, force: true });
  });
  const workspaceId = "reporting-workspace";
  const config = { provider: "codex", cwd: workdir } as const;
  const main = await first.manager.createAgent(config, undefined, {
    workspaceId,
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const createChild = (parentId: string) =>
    first.manager.createAgent(config, undefined, {
      workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: parentId, [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true" },
    });
  const human = await createChild(main.id);
  const automatic = await createChild(main.id);
  const grandchild = await createChild(automatic.id);
  await first.manager.runAgent(human.id, "Human input", { clientMessageId: "human" });
  await first.manager.runAgent(
    automatic.id,
    prepareAgentMessage("Finished delegated work", {
      kind: "agent-notification",
      agentId: grandchild.id,
      event: "finished",
    }).prompt,
    { clientMessageId: "automatic" },
  );
  await first.manager.getTimelineRows(human.id);
  await first.manager.getTimelineRows(automatic.id);
  await close(first.manager);
  expect((await second.registry.get(human.id))?.labels).not.toHaveProperty(PARENT_REPORTING_LABEL);

  await Promise.all([
    second.manager.createAgentFromRecord(human.id),
    second.manager.updateAgentMetadata(human.id, {
      labels: { [MOBILE_OPEN_AGENT_TAB_LABEL]: "true" },
    }),
    second.manager.createAgentFromRecord(automatic.id),
  ]);
  const disk = new AgentStorage(storagePath, logger);
  const humanLabels = {
    [PARENT_REPORTING_LABEL]: EXPLICIT_PARENT_REPORTING,
    [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true",
    [MOBILE_OPEN_AGENT_TAB_LABEL]: "true",
  };
  expect((await disk.get(human.id))?.labels).toMatchObject(humanLabels);
  expect(second.manager.getAgent(human.id)?.labels).toMatchObject(humanLabels);
  expect((await disk.get(automatic.id))?.labels).not.toHaveProperty(PARENT_REPORTING_LABEL);
  expect(await second.manager.convergeLegacyParentReporting(grandchild.id, true)).toBeNull();
  expect((await second.registry.get(grandchild.id))?.labels).not.toHaveProperty(
    PARENT_REPORTING_LABEL,
  );
});

function createRecordingMainControlClient(workdir: string) {
  const receivedByAgent = new Map<string, AgentPromptInput[]>();
  const recordPrompt = (agentId: string, prompt: AgentPromptInput | undefined) => {
    if (prompt === undefined) return;
    const list = receivedByAgent.get(agentId) ?? [];
    list.push(prompt);
    receivedByAgent.set(agentId, list);
  };
  const makeSession = (
    config: AgentSessionConfig,
    agentId: string,
    persisted?: AgentPersistenceHandle,
  ) =>
    new (class extends TestAgentSession {
      override describePersistence() {
        return persisted
          ? { provider: persisted.provider, sessionId: persisted.sessionId }
          : super.describePersistence();
      }

      override async startTurn(prompt?: AgentPromptInput) {
        recordPrompt(agentId, prompt);
        return super.startTurn();
      }
    })(config);
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig, context?: AgentLaunchContext) {
      this.createdConfigs.push(config);
      return makeSession(config, context?.agentId ?? "unknown");
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      context?: AgentLaunchContext,
    ) {
      this.resumeOverrides.push(overrides);
      return makeSession(
        { provider: handle.provider, cwd: workdir, ...overrides },
        context?.agentId ?? "unknown",
        handle,
      );
    }
  })();
  return { client, receivedByAgent };
}

test("Main Control dynamically reads live host instructions across reload and disk reopen without affecting other roles", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-main-prompt-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const { client, receivedByAgent } = createRecordingMainControlClient(workdir);
  const promptsFor = (agentId: string) => receivedByAgent.get(agentId) ?? [];
  const lastCreatedPrompt = () => client.createdConfigs.at(-1)?.daemonAppendSystemPrompt;
  const lastResumePrompt = () => client.resumeOverrides.at(-1)?.daemonAppendSystemPrompt;
  const buildManager = (registry: AgentStorage, mainControlAppendSystemPrompt: string) =>
    new AgentManager({
      clients: { codex: client },
      registry,
      logger,
      mainControlAppendSystemPrompt,
    });
  const manager = buildManager(storage, "First policy");
  const config = { provider: "codex", cwd: workdir } as const;
  const labels = { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE };
  const createMain = (workspaceId: string) =>
    manager.createAgent(config, undefined, { workspaceId, labels });
  const createSilent = (workspaceId: string) =>
    manager.createSilentWorkspaceMainAgent({ config, workspaceId });
  const closeAll = (owner: AgentManager) =>
    Promise.all(owner.listAgents().map(({ id }) => owner.closeAgent(id)));
  const managers = [manager];
  onTestFinished(async () => {
    for (const owner of managers) await closeAll(owner);
    rmSync(workdir, { recursive: true, force: true });
  });

  const live = await createMain("first");
  expect(lastCreatedPrompt()).toBe(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  await manager.runAgent(live.id, "First live turn");
  expect(promptsFor(live.id)[0]).toEqual(
    expect.stringContaining("\nFirst policy\n[/Workspace Main Control Instructions:"),
  );
  expect(promptsFor(live.id)[0]).toContain(
    "Proactively delegate all task-relevant read-only inspection, code/config/log/status queries, and cross-workspace read-only alignment end-to-end without asking the user whether to continue.",
  );
  expect(promptsFor(live.id)[0]).toContain(
    "Stop and ask for explicit confirmation only for state-changing actions (local file writes, Git writes, remote writes/deploys/messages), irreversible or high-cost actions, substantive scope or business ambiguities, or explicit safety boundaries (credentials, archived sessions, external browser links).",
  );
  await manager.runAgent(live.id, "Repeat live turn");
  expect(promptsFor(live.id)[1]).toBe("Repeat live turn");

  const silent = await createSilent("silent");
  const legacy = await createSilent("legacy");
  await storage.upsert({ ...legacy, mainControlSystemPrompt: undefined });

  // Hot reload updates the live Main Control session on its next turn without restarting CLI.
  manager.setMainControlAppendSystemPrompt("Second policy");
  const liveSessionBeforeHotReload = manager.getAgent(live.id)?.session;
  await manager.setAgentMainControl(live.id, true);
  await manager.runAgent(live.id, "Hot reloaded turn");
  expect(manager.getAgent(live.id)?.session).toBe(liveSessionBeforeHotReload);
  expect(promptsFor(live.id)[2]).toEqual(
    expect.stringContaining("\nSecond policy\n[/Workspace Main Control Instructions:"),
  );
  await manager.runAgent(live.id, "After hot reload");
  expect(promptsFor(live.id)[3]).toBe("After hot reload");

  await manager.reloadAgentSession(live.id);
  expect(lastResumePrompt()).toBe(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  const collected = await runtimeCleanup(manager)({ now: new Date(Date.now() + 61 * 60_000) });
  expect(collected.collected.map(({ agentId }) => agentId)).toEqual([live.id]);
  expect(manager.getAgent(live.id)).toBeNull();
  await ensureAgentLoaded(live.id, { agentManager: manager, agentStorage: storage, logger });
  expect(lastResumePrompt()).toBe(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  await manager.runAgent(live.id, childReport);
  expect(promptsFor(live.id).at(-1)).toContain("\nSecond policy\n[/Workspace");
  await manager.runAgent(live.id, childFinished);
  expect(promptsFor(live.id).at(-1)).toContain(MAIN_CONTROL_DRIFT_REMINDER);

  const second = await createMain("second");
  expect(lastCreatedPrompt()).toBe(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  const child = await manager.createAgent(config, undefined, {
    workspaceId: "second",
    labels: { [PARENT_AGENT_ID_LABEL]: second.id },
  });
  const childPrompt = lastCreatedPrompt();
  expect(childPrompt).toContain("Role: Level-1 Module Lead");
  expect(childPrompt).not.toContain("Second policy");
  const grandchild = await manager.createAgent(config, undefined, {
    workspaceId: "second",
    labels: { [PARENT_AGENT_ID_LABEL]: child.id },
  });
  expect(lastCreatedPrompt()).toContain(
    'Start an automatically reported final response with "Confirmation:"',
  );
  const independent = await manager.createAgent(config, undefined, { workspaceId: "second" });
  expect(lastCreatedPrompt()).toBeUndefined();
  await manager.runAgent(independent.id, "Normal root turn");
  expect(promptsFor(independent.id)).toEqual(["Normal root turn"]);

  manager.setMainControlAppendSystemPrompt("");
  const blank = await createMain("blank");
  expect(lastCreatedPrompt()).toBe(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  await closeAll(manager);

  // Reopening from disk preserves optional StoredAgentRecord.mainControlSystemPrompt compatibility
  // while runtime always reads live mainControlAppendSystemPrompt rather than stale snapshots.
  const reloadedStorage = new AgentStorage(storagePath, logger);
  const reopened = buildManager(reloadedStorage, "Restarted with different policy");
  managers.push(reopened);
  const liveRecord = await reloadedStorage.get(live.id);
  if (!liveRecord?.persistence) throw new Error("Main Control persistence handle was not saved");
  expect(liveRecord.mainControlSystemPrompt).toBe("First policy");
  await reopened.resumeAgentFromPersistence(liveRecord.persistence, config, live.id);
  expect(lastResumePrompt()).toBe(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  await reopened.runAgent(live.id, "Resumed after daemon restart");
  expect(promptsFor(live.id).at(-1)).toEqual(
    expect.stringContaining(
      "\nRestarted with different policy\n[/Workspace Main Control Instructions:",
    ),
  );
  expect(promptsFor(live.id).at(-1)).not.toContain("First policy");

  await reopened.createAgentFromRecord(silent.id);
  await reopened.runAgent(silent.id, "Opened silent main");
  expect(promptsFor(silent.id)[0]).toEqual(
    expect.stringContaining(
      "\nRestarted with different policy\n[/Workspace Main Control Instructions:",
    ),
  );
  await reopened.createAgentFromRecord(legacy.id);
  expect((await reloadedStorage.get(legacy.id))?.mainControlSystemPrompt).toBeUndefined();
  await reopened.runAgent(legacy.id, "Opened legacy main");
  expect(promptsFor(legacy.id)[0]).toEqual(
    expect.stringContaining(
      "\nRestarted with different policy\n[/Workspace Main Control Instructions:",
    ),
  );
  await reopened.archiveSnapshot(blank.id, new Date().toISOString());
  await expect(reopened.unarchiveSnapshot(blank.id)).resolves.toBe(true);
  await ensureAgentLoaded(blank.id, {
    agentManager: reopened,
    agentStorage: reloadedStorage,
    logger,
  });
  expect(lastResumePrompt()).toBe(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  expect((await reloadedStorage.get(blank.id))?.mainControlSystemPrompt).toBe("");
  for (const agent of [child, grandchild, independent]) {
    expect((await reloadedStorage.get(agent.id))?.mainControlSystemPrompt).toBeUndefined();
  }
});

test("bidirectional Main Control toggle injects live instructions on enable and one-time downgrade notice on disable", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-main-turn-prompt-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const received: AgentPromptInput[] = [];
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      this.createdConfigs.push(config);
      return new (class extends TestAgentSession {
        override async startTurn(prompt?: AgentPromptInput) {
          if (prompt === undefined) throw new Error("Expected a provider prompt");
          received.push(prompt);
          return super.startTurn();
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: "workspace",
  });
  const initialSession = manager.getAgent(agent.id)?.session;

  manager.setMainControlAppendSystemPrompt("At promotion");
  await manager.setAgentMainControl(agent.id, true);
  expect(manager.getAgent(agent.id)?.session).toBe(initialSession);
  manager.setMainControlAppendSystemPrompt("After promotion");
  await manager.runAgent(agent.id, "First turn");
  expect(received[0]).toEqual(expect.stringContaining("\nAfter promotion\n[/Workspace"));
  await manager.runAgent(agent.id, "Second turn");
  expect(received[1]).toBe("Second turn");

  await manager.setAgentMainControl(agent.id, false);
  expect(manager.getAgent(agent.id)?.session).toBe(initialSession);
  expect((await storage.get(agent.id))?.mainControlSystemPrompt).toBeUndefined();
  await manager.runAgent(agent.id, "After demotion");
  expect(received[2]).toBe(`${MAIN_CONTROL_DOWNGRADE_NOTICE}\n\nAfter demotion`);
  await manager.runAgent(agent.id, "Second after demotion");
  expect(received[3]).toBe("Second after demotion");

  await manager.setAgentMainControl(agent.id, true);
  await manager.runAgent(agent.id, "After re-promotion");
  expect(received[4]).toEqual(expect.stringContaining("\nAfter promotion\n[/Workspace"));
  expect(received[4]).not.toContain("[Workspace Role Updated]");
  await manager.setAgentMainControl(agent.id, false);
  await manager.runAgent(agent.id, childReport);
  expect(received[5]).toBe(`${MAIN_CONTROL_DOWNGRADE_NOTICE}\n\n${childReport}`);
  await manager.runAgent(agent.id, "Ordinary work");
  expect(received[6]).toBe("Ordinary work");
});

test("pendingMainControlDowngrade persists across daemon restart and clears on disk after one turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-downgrade-restart-"));
  const storagePath = join(workdir, "agents");
  const firstStorage = new AgentStorage(storagePath, logger);
  const { client, receivedByAgent } = createRecordingMainControlClient(workdir);
  const firstManager = new AgentManager({
    clients: { codex: client },
    registry: firstStorage,
    logger,
    mainControlAppendSystemPrompt: "Host main policy",
  });
  const managers = [firstManager];
  onTestFinished(async () => {
    for (const owner of managers) {
      await Promise.all(owner.listAgents().map(({ id }) => owner.closeAgent(id)));
    }
    rmSync(workdir, { recursive: true, force: true });
  });

  const agent = await firstManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: "workspace",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  await firstManager.runAgent(agent.id, "Turn while main");
  expect(receivedByAgent.get(agent.id)?.[0]).toMatch(/^\[Workspace Main Control Instructions\]\n/);

  // Demote and verify pendingMainControlDowngrade is durably written before restart.
  await firstManager.setAgentMainControl(agent.id, false);
  expect((await firstStorage.get(agent.id))?.pendingMainControlDowngrade).toBe(true);
  await firstManager.closeAgent(agent.id);

  // Simulate daemon restart with brand-new AgentStorage and AgentManager instances.
  const restartedStorage = new AgentStorage(storagePath, logger);
  const restartedManager = new AgentManager({
    clients: { codex: client },
    registry: restartedStorage,
    logger,
    mainControlAppendSystemPrompt: "Host main policy",
  });
  managers.push(restartedManager);
  const persisted = await restartedStorage.get(agent.id);
  if (!persisted?.persistence) throw new Error("Expected persisted session handle");
  expect(persisted.pendingMainControlDowngrade).toBe(true);

  await restartedManager.resumeAgentFromPersistence(
    persisted.persistence,
    { provider: "codex", cwd: workdir },
    agent.id,
  );
  await restartedManager.runAgent(agent.id, "First turn after restart");
  expect(receivedByAgent.get(agent.id)?.at(-1)).toBe(
    `${MAIN_CONTROL_DOWNGRADE_NOTICE}\n\nFirst turn after restart`,
  );
  expect((await restartedStorage.get(agent.id))?.pendingMainControlDowngrade).toBeUndefined();

  await restartedManager.runAgent(agent.id, "Second turn after restart");
  expect(receivedByAgent.get(agent.id)?.at(-1)).toBe("Second turn after restart");
});

test("Claude, Codex, and Antigravity Main Control all use deferred turn envelopes and hot-reload live policy", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-main-turn-fallback-"));
  const received = new Map<string, AgentPromptInput[]>();
  const makeClient = (provider: "claude" | "codex" | "antigravity") =>
    new (class extends TestAgentClient {
      override async createSession(config: AgentSessionConfig) {
        this.createdConfigs.push(config);
        return new (class extends TestAgentSession {
          override async startTurn(prompt?: AgentPromptInput) {
            if (prompt === undefined) throw new Error("Expected a provider prompt");
            const list = received.get(provider) ?? [];
            list.push(prompt);
            received.set(provider, list);
            return super.startTurn();
          }
        })(config);
      }
    })(provider);

  const claude = makeClient("claude");
  const codex = makeClient("codex");
  const antigravity = makeClient("antigravity");
  const manager = new AgentManager({
    clients: { claude, codex, antigravity },
    logger,
    mainControlAppendSystemPrompt: "Initial policy",
  });
  onTestFinished(async () => {
    for (const { id } of manager.listAgents()) await manager.closeAgent(id);
    rmSync(workdir, { recursive: true, force: true });
  });

  const providers = [
    { name: "claude" as const, client: claude },
    { name: "codex" as const, client: codex },
    { name: "antigravity" as const, client: antigravity },
  ];
  const agents = [];
  for (const { name } of providers) {
    agents.push(
      await manager.createAgent({ provider: name, cwd: workdir }, undefined, {
        workspaceId: `ws-${name}`,
        labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
      }),
    );
  }
  manager.setMainControlAppendSystemPrompt("Live host policy");
  for (const agent of agents) {
    await manager.runAgent(agent.id, "First turn");
    await manager.runAgent(agent.id, "Second turn");
  }
  manager.setMainControlAppendSystemPrompt("Hot-reloaded policy");
  for (const agent of agents) {
    await manager.runAgent(agent.id, "Third turn");
  }

  for (const { name, client } of providers) {
    expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toBe(
      WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES,
    );
    expect(received.get(name)).toEqual([
      expect.stringMatching(/^\[Workspace Main Control Instructions\]\n/),
      name === "antigravity"
        ? expect.stringContaining(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES)
        : "Second turn",
      expect.stringContaining("\nHot-reloaded policy\n[/Workspace Main Control Instructions:"),
    ]);
    expect(received.get(name)?.[0]).toContain("\nLive host policy\n[/Workspace");
  }
});

test("reqws subrepo cwd auto-injects layer-2 ancestor constraints before layer-4 Main Control with fingerprint dedup and clean timeline", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-manager-reqws-layer2-"));
  const reqwsRoot = join(root, "ws-req");
  const subrepo = join(reqwsRoot, "sub-repo");
  const normalRepo = join(root, "normal-repo");
  mkdirSync(subrepo, { recursive: true });
  mkdirSync(normalRepo, { recursive: true });
  writeFileSync(join(reqwsRoot, ".req-workspace.json"), '{"name":"demo"}\n', "utf8");
  writeFileSync(join(reqwsRoot, "AGENTS.md"), "Layer-2 workspace rule v1", "utf8");

  const received = new Map<string, AgentPromptInput[]>();
  const storage = new AgentStorage(join(root, "agents"), logger);
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig, context?: AgentLaunchContext) {
      this.createdConfigs.push(config);
      const agentId = context?.agentId ?? "unknown";
      return new (class extends TestAgentSession {
        override async startTurn(prompt?: AgentPromptInput) {
          if (prompt !== undefined) {
            const list = received.get(agentId) ?? [];
            list.push(prompt);
            received.set(agentId, list);
          }
          const echoed = typeof prompt === "string" ? prompt : "";
          const turnId = `turn-${randomUUID()}`;
          setTimeout(() => {
            this.pushEvent({ type: "turn_started", provider: config.provider, turnId });
            this.pushEvent({
              type: "timeline",
              provider: config.provider,
              turnId,
              item: { type: "user_message", text: echoed },
            });
            this.pushEvent({ type: "turn_completed", provider: config.provider, turnId });
          }, 0);
          return { turnId };
        }
      })(config);
    }
  })("claude");

  const manager = new AgentManager({
    clients: { claude: client },
    registry: storage,
    logger,
    mainControlAppendSystemPrompt: "Layer-4 main control rule",
  });
  onTestFinished(async () => {
    for (const { id } of manager.listAgents()) await manager.closeAgent(id);
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Ordinary session in reqws subrepo: gets layer-2 once, zero layer-4 Main Control.
  const subNormal = await manager.createAgent({ provider: "claude", cwd: subrepo }, undefined, {
    workspaceId: "ws-sub-normal",
  });
  await manager.runAgent(subNormal.id, "Normal turn 1");
  await manager.runAgent(subNormal.id, "Normal turn 2");
  const subNormalTurn1 = String(received.get(subNormal.id)?.[0] ?? "");
  expect(subNormalTurn1).toMatch(/^\[Workspace Ancestor Constraints\]\n/);
  expect(subNormalTurn1).toContain("Layer-2 workspace rule v1");
  expect(subNormalTurn1).not.toContain("[Workspace Main Control Instructions]");
  expect(received.get(subNormal.id)?.[1]).toBe("Normal turn 2");

  // Updating reqwsRoot/AGENTS.md re-injects layer-2 once on content fingerprint change.
  writeFileSync(join(reqwsRoot, "AGENTS.md"), "Layer-2 workspace rule v2", "utf8");
  await manager.runAgent(subNormal.id, "Normal turn 3");
  expect(String(received.get(subNormal.id)?.[2] ?? "")).toContain("Layer-2 workspace rule v2");
  await manager.runAgent(subNormal.id, "Normal turn 4");
  expect(received.get(subNormal.id)?.[3]).toBe("Normal turn 4");
  expect(
    manager
      .getTimeline(subNormal.id)
      .flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
  ).toEqual(["Normal turn 1", "Normal turn 2", "Normal turn 3", "Normal turn 4"]);

  // 2. Main Control session in reqws subrepo: layer-2 strictly BEFORE layer-4, timeline stays clean,
  // and dynamic downgrade emits one-time [Workspace Role Updated] also stripped from timeline.
  const subMain = await manager.createAgent({ provider: "claude", cwd: subrepo }, undefined, {
    workspaceId: "ws-sub-main",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  await manager.runAgent(subMain.id, "Main turn 1");
  const subMainTurn1 = String(received.get(subMain.id)?.[0] ?? "");
  const layer2Idx = subMainTurn1.indexOf("[Workspace Ancestor Constraints]");
  const layer4Idx = subMainTurn1.indexOf("[Workspace Main Control Instructions]");
  const userIdx = subMainTurn1.indexOf("Main turn 1");
  expect(layer2Idx).toBe(0);
  expect(layer4Idx).toBeGreaterThan(layer2Idx);
  expect(userIdx).toBeGreaterThan(layer4Idx);
  expect(subMainTurn1).toContain("Layer-2 workspace rule v2");
  expect(subMainTurn1).toContain("Layer-4 main control rule");

  await manager.setAgentMainControl(subMain.id, false);
  await manager.runAgent(subMain.id, "Demoted turn 2");
  expect(received.get(subMain.id)?.[1]).toBe(`${MAIN_CONTROL_DOWNGRADE_NOTICE}\n\nDemoted turn 2`);
  expect(
    manager
      .getTimeline(subMain.id)
      .flatMap((item) => (item.type === "user_message" ? [item.text] : [])),
  ).toEqual(["Main turn 1", "Demoted turn 2"]);

  // 3. reqwsRoot cwd and normal repo cwd: zero layer-2 duplicate injection.
  const rootNormal = await manager.createAgent({ provider: "claude", cwd: reqwsRoot }, undefined, {
    workspaceId: "ws-reqws-root",
  });
  const plainNormal = await manager.createAgent(
    { provider: "claude", cwd: normalRepo },
    undefined,
    { workspaceId: "ws-plain-repo" },
  );
  await manager.runAgent(rootNormal.id, "At reqws root");
  await manager.runAgent(plainNormal.id, "At normal repo");
  expect(received.get(rootNormal.id)).toEqual(["At reqws root"]);
  expect(received.get(plainNormal.id)).toEqual(["At normal repo"]);
});

test("foreground turns persist rule and skill changes for a cold resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "dynamic-context-cold-"));
  const cwd = join(root, "workspace", "repo");
  const workspace = join(cwd, "..");
  const skillDir = join(cwd, ".agents", "skills", "test-skill");
  const storagePath = join(root, "agents");
  mkdirSync(skillDir, { recursive: true });
  const { client, receivedByAgent } = createRecordingMainControlClient(cwd);
  const storage = new AgentStorage(storagePath, logger);
  const first = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const nextStorage = new AgentStorage(storagePath, logger);
  const next = new AgentManager({ clients: { codex: client }, registry: nextStorage, logger });
  onTestFinished(async () => {
    for (const manager of [first, next]) {
      for (const { id } of manager.listAgents()) await manager.closeAgent(id);
    }
    rmSync(root, { recursive: true, force: true });
  });

  const unchanged = "Keep this private paragraph out of the delta. ".repeat(210);
  const repoFile = join(cwd, "AGENTS.md");
  const workspaceFile = join(workspace, "AGENTS.md");
  const marker = join(workspace, ".req-workspace.json");
  const skill = join(skillDir, "SKILL.md");
  writeFileSync(
    repoFile,
    `Intro\n## Kept\n${unchanged}\n## Edited\nold value\n## Deleted\nold section`,
  );
  writeFileSync(workspaceFile, "Workspace v1");
  writeFileSync(skill, "---\nname: test-skill\ndescription: v1\n---\nbody one");
  const config = { provider: "codex", cwd } as const;
  const agent = await first.createAgent(config, undefined, { env: { HOME: join(root, "home") } });
  const lastPrompt = () => String(receivedByAgent.get(agent.id)?.at(-1));
  await first.runAgent(agent.id, "first");
  expect(lastPrompt()).toBe("first");

  writeFileSync(marker, "{}");
  writeFileSync(
    repoFile,
    `Intro\n## Kept\n${unchanged}\n## Edited\nnew value\n## Added\nnew section`,
  );
  writeFileSync(skill, "---\nname: test-skill\ndescription: v1\n---\nbody two");
  first.setAppendSystemPrompt("Latest appended role");
  await first.runAgent(agent.id, "hot");
  const hot = lastPrompt();
  expect(hot).toContain("Workspace v1");
  expect(hot).toContain("## Edited\nnew value");
  expect(hot).toContain("## Added\nnew section");
  expect(hot).toContain("Withdraw earlier section: ## Deleted");
  expect(hot).toContain("~updated test-skill");
  expect(hot).toContain("Latest appended role");
  expect(hot).not.toContain("Keep this private paragraph");
  await first.runAgent(agent.id, "unchanged");
  expect(lastPrompt()).toBe("unchanged");
  await first.closeAgent(agent.id);

  const saved = await nextStorage.get(agent.id);
  const handle = saved?.persistence;
  if (!handle) throw new Error("Missing persisted session");
  expect(Object.keys(handle.metadata?.dynamicContext ?? {})).toEqual([
    "global",
    "workspace",
    "repository",
    "role",
    "skills",
  ]);
  expect(JSON.stringify(handle.metadata?.dynamicContext)).not.toContain("new value");
  rmSync(marker);
  rmSync(skill);
  writeFileSync(repoFile, "");
  const secondSkill = join(skillDir, "SKILL.md");
  writeFileSync(secondSkill, "---\nname: new-skill\ndescription: v3\n---\nnew body");
  await next.resumeAgentFromPersistence(handle, config, agent.id);
  await next.runAgent(agent.id, "cold");
  expect(lastPrompt()).toContain("Withdraw all earlier instructions");
  expect(lastPrompt()).toContain(workspaceFile);
  expect(lastPrompt()).toContain(repoFile);
  expect(lastPrompt()).toContain(
    "Withdraw all earlier instructions from Paseo daemon appended prompt",
  );
  expect(lastPrompt()).toContain("-removed test-skill");
  expect(lastPrompt()).toContain("+added new-skill");
  await next.runAgent(agent.id, "next");
  expect(lastPrompt()).toBe("next");
});

function dynamicContextTest() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dynamic-context-repair-")));
  const cwd = join(root, "outer", "inner", "repo");
  const home = join(root, "home");
  const storagePath = join(root, "agents");
  mkdirSync(cwd, { recursive: true });
  const { client, receivedByAgent } = createRecordingMainControlClient(cwd);
  const managers: AgentManager[] = [];
  function open() {
    const storage = new AgentStorage(storagePath, logger);
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    managers.push(manager);
    return { manager, storage };
  }
  onTestFinished(async () => {
    for (const manager of managers) {
      for (const { id } of manager.listAgents()) await manager.closeAgent(id);
    }
    rmSync(root, { recursive: true, force: true });
  });
  const config = { provider: "codex", cwd } as const;
  const latest = (agentId: string) => String(receivedByAgent.get(agentId)?.at(-1));
  const create = (manager: AgentManager) =>
    manager.createAgent(config, undefined, {
      env: { HOME: home, CODEX_HOME: join(home, ".codex") },
    });
  return { root, cwd, home, config, open, create, latest };
}

const childReport = formatAgentMessage({
  id: "child-report",
  source: {
    kind: "agent-message",
    agentId: "lead",
    reportStatus: "completed",
    reportKind: "finding",
  },
  text: "Checks passed",
});
const childFinished = formatAgentMessage({
  id: "child-finished",
  source: { kind: "agent-notification", agentId: "lead", event: "finished" },
  text: "Lead finished",
});

test("Workspace Main Control sends one full report header after a provider switch and reset", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "main-provider-switch-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const inputs: string[] = [];
  const manager = new AgentManager({
    clients: {
      claude: createTestAgentClient("claude"),
      codex: createTestAgentClient("codex", {
        onStartTurn: (prompt) => inputs.push(String(prompt)),
      }),
    },
    registry: storage,
    mainControlAppendSystemPrompt: "Current host instructions",
    logger,
  });
  const { id } = await manager.createAgent({ provider: "claude", cwd }, undefined, {
    workspaceId: "switch-main",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  onTestFinished(async () => {
    await manager.closeAgent(id);
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  });
  await manager.runAgent(id, "Coordinate");
  await manager.switchAgentProvider(id, { provider: "codex" });
  await manager.runAgent(id, childReport);
  await manager.runAgent(id, childFinished);
  await manager.runAgent(id, "Follow up");
  expect(inputs.filter((text) => text.includes(MAIN_CONTROL_PROMPT_HEADER))).toHaveLength(1);
  expect(inputs[0]).toContain("Current host instructions");
  expect(inputs[0]).toContain(childReport);
  expect(inputs[1]).toContain(MAIN_CONTROL_DRIFT_REMINDER);
  expect(stripMainControlPromptHeader(inputs[1]!, id)).toBe(childFinished);
  expect(inputs[2]).toBe("Follow up");
  await manager.resetAgentSession(id);
  await manager.runAgent(id, childReport);
  expect(inputs[3]).toContain(MAIN_CONTROL_PROMPT_HEADER);
  expect(inputs[3]).toContain(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
});

test("Workspace Main Control 1215 reasserts rules after live compaction and defers unrelated changes until human input", async () => {
  const { cwd, config, home, open, latest } = dynamicContextTest();
  const { manager, storage } = open();
  const repo = join(cwd, "AGENTS.md");
  writeFileSync(repo, "Original repo rules");
  const policy = "Current policy " + "x".repeat(18000);
  manager.setMainControlAppendSystemPrompt(policy);
  const { id, session } = await manager.createAgent(config, undefined, {
    env: { HOME: home, CODEX_HOME: join(home, ".codex") },
    workspaceId: "compact-main",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const live = session as TestAgentSession;
  const completed = { type: "compaction", status: "completed", trigger: "auto" } as const;
  const emit = (turnId: string, item: AgentTimelineItem) =>
    live.pushEvent({ type: "timeline", provider: "codex", turnId, item });
  await manager.runAgent(id, "Start");
  const before = (await storage.get(id))?.persistence?.metadata?.dynamicContext;
  vi.spyOn(live, "streamHistory").mockImplementation(async function* () {
    yield { type: "timeline", provider: "codex", item: completed };
  });
  await manager.hydrateTimelineFromProvider(id, { force: true });
  emit("loading", { ...completed, status: "loading" });
  live.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "timeline", id: "child", item: completed },
  });
  await manager.flush();
  await manager.runAgent(id, childFinished);
  expect(latest(id)).toContain(MAIN_CONTROL_DRIFT_REMINDER);
  expect(latest(id)).not.toContain(MAIN_CONTROL_PROMPT_HEADER);
  writeFileSync(repo, "Changed repo rules");
  emit("automatic", completed);
  emit("automatic", completed);
  await manager.flush();
  await manager.runAgent(id, childReport);
  expect(latest(id)).toContain(policy);
  expect(latest(id)).toContain(WORKSPACE_MAIN_CONTROL_PERSISTENT_RULES);
  expect(latest(id)).not.toContain("Changed repo rules");
  expect(stripMainControlPromptHeader(latest(id), id)).toBe(childReport);
  expect((await storage.get(id))?.persistence?.metadata?.dynamicContext).toMatchObject({
    ...(before as object),
    role: expect.any(Array),
  });
  emit("automatic", completed);
  await manager.flush();
  await manager.runAgent(id, childFinished);
  expect(latest(id)).toContain(MAIN_CONTROL_DRIFT_REMINDER);
  await manager.runAgent(id, "Next human turn");
  expect(latest(id)).toContain("Changed repo rules");
  expect(latest(id)).not.toContain(MAIN_CONTROL_PROMPT_HEADER);
  await manager.runAgent(id, "/compact");
  expect(latest(id)).toBe("/compact");
  emit("manual", { ...completed, trigger: "manual" });
  await manager.flush();
  await manager.runAgent(id, "After manual compact");
  expect(latest(id)).toContain(policy);
  expect(latest(id)).not.toContain("Changed repo rules");
  await manager.runAgent(id, "Repeat");
  expect(latest(id)).toBe("Repeat");
});

test("Workspace Main Control retries a rejected report and retains compaction received during acceptance", async () => {
  const { config, open, latest } = dynamicContextTest();
  const { manager } = open();
  const { id, session } = await manager.createAgent(config, undefined, {
    workspaceId: "retry-main",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const send = session!.startTurn.bind(session);
  const start = vi.spyOn(session!, "startTurn");
  start.mockRejectedValueOnce(new AgentTurnStartRejectedError("Rejected report"));
  await expect(manager.runAgent(id, childReport)).rejects.toThrow("Rejected report");
  expect(start.mock.calls[0]?.[0]).toContain(MAIN_CONTROL_PROMPT_HEADER);
  start.mockImplementationOnce(async (prompt, options) => {
    (session as TestAgentSession).pushEvent({
      type: "timeline",
      provider: "codex",
      item: { type: "compaction", status: "completed" },
    });
    return send(prompt, options);
  });
  await manager.runAgent(id, childReport);
  expect(latest(id)).toContain(MAIN_CONTROL_PROMPT_HEADER);
  await manager.runAgent(id, childFinished);
  expect(latest(id)).toContain(MAIN_CONTROL_PROMPT_HEADER);
  await manager.runAgent(id, childFinished);
  expect(latest(id)).toContain(MAIN_CONTROL_DRIFT_REMINDER);
});

test("Workspace Main Control steers preserve input blocks and leave the next full reinjection pending", async () => {
  const { config, open } = dynamicContextTest();
  const { manager } = open();
  const { id, session } = await manager.createAgent(config, undefined, {
    workspaceId: "steer-main",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const live = session as TestAgentSession;
  const steer = vi.fn<NonNullable<AgentSession["steerActiveTurn"]>>(async () => ({
    status: "accepted",
  }));
  session!.steerActiveTurn = steer;
  const start = vi.spyOn(session!, "startTurn").mockResolvedValueOnce({ turnId: "active" });
  const running = manager.runAgent(id, "Coordinate");
  await manager.waitForAgentRunStart(id);
  live.pushEvent({
    type: "timeline",
    provider: "codex",
    turnId: "active",
    item: { type: "compaction", status: "completed" },
  });
  const attachment = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } as const;
  const prompt = [{ type: "text" as const, text: "Review image" }, attachment];
  await manager.steerAgentRun(id, prompt, { clientMessageId: "image-steer" });
  expect(steer.mock.calls[0]?.[0]).toEqual([
    { type: "text", text: expect.stringContaining(MAIN_CONTROL_DRIFT_REMINDER) },
    attachment,
  ]);
  expect(prompt[0]).toEqual({ type: "text", text: "Review image" });
  await manager.steerOrReplaceActiveTurn(id, childReport, { clientMessageId: "child-report" });
  const report = String(steer.mock.calls[1]?.[0]);
  expect(report).toContain(MAIN_CONTROL_DRIFT_REMINDER);
  expect(stripMainControlPromptHeader(report, id)).toBe(childReport);
  await manager.steerAgentRun(id, "/compact");
  expect(steer.mock.calls[2]?.[0]).toBe("/compact");
  await manager.steerAgentRun(id, "Peer", { turnAuthorization: "peer-read-only" });
  expect(steer.mock.calls[3]?.[0]).toBe("Peer");
  live.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active" });
  await running;
  await manager.runAgent(id, "Next");
  expect(start.mock.lastCall?.[0]).toContain(MAIN_CONTROL_PROMPT_HEADER);
  expect(JSON.stringify(manager.getTimeline(id))).not.toContain(MAIN_CONTROL_DRIFT_REMINDER);
});

test("dynamic context sends both first-turn prefixes when their combined size exceeds 16 KiB", async () => {
  const { root, config, home, open, latest } = dynamicContextTest();
  const outer = join(root, "outer");
  const workspaceRules = "W".repeat(13 * 1024 - 3) + "END";
  const mainRules = "M".repeat(4 * 1024 - 3) + "END";
  writeFileSync(join(outer, ".req-workspace.json"), "{}");
  writeFileSync(join(outer, "AGENTS.md"), workspaceRules);

  const { manager } = open();
  manager.setMainControlAppendSystemPrompt(mainRules);
  const agent = await manager.createAgent(config, undefined, {
    env: { HOME: home, CODEX_HOME: join(home, ".codex") },
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    workspaceId: "first-turn-prefixes",
  });

  await manager.runAgent(agent.id, "first");
  const prompt = latest(agent.id);
  expect(Buffer.byteLength(prompt)).toBeGreaterThan(16 * 1024);
  expect(prompt).toContain(workspaceRules);
  expect(prompt).toContain(mainRules);
  expect(prompt.indexOf(workspaceRules)).toBeLessThan(prompt.indexOf(mainRules));

  await manager.runAgent(agent.id, "next");
  expect(latest(agent.id)).toBe("next");
});

test("dynamic context delivers compact changes first and retries deferred sections after a cold resume", async () => {
  const { cwd, config, open, create, latest } = dynamicContextTest();
  const { manager } = open();
  const file = join(cwd, "AGENTS.md");
  const removed = join(cwd, "CLAUDE.md");
  const skillDir = join(cwd, ".agents", "skills", "tracked");
  const skill = join(skillDir, "SKILL.md");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(file, "## Alpha\nold A\n## Bravo\nold B\n## Deleted\nold C");
  writeFileSync(removed, "withdraw me");
  writeFileSync(skill, "---\nname: tracked\ndescription: V1\n---\nold");
  const agent = await create(manager);
  await manager.runAgent(agent.id, "first");

  writeFileSync(
    file,
    [
      "## Alpha\n" + "新".repeat(3500),
      "## Bravo\n" + "b".repeat(10000),
      "## Too large\n" + "c".repeat(17000),
    ].join("\n"),
  );
  rmSync(removed);
  writeFileSync(skill, "---\nname: tracked\ndescription: V2\n---\nnew");
  await manager.runAgent(agent.id, "apply");
  const hot = latest(agent.id);
  expect(Buffer.byteLength(hot)).toBeLessThan(16 * 1024);
  expect(hot).toContain("Withdraw all earlier instructions from " + removed);
  expect(hot).toContain("Withdraw earlier section: ## Deleted");
  expect(hot).toContain("~updated tracked");
  expect(hot).toContain("## Alpha");
  expect(hot).not.toContain("## Bravo");
  expect(hot).not.toContain("## Too large");
  expect(hot).toContain("Deferred context updates");
  expect(hot).toContain(file);

  await manager.closeAgent(agent.id);
  const { manager: resumed, storage } = open();
  const handle = (await storage.get(agent.id))?.persistence;
  if (!handle) throw new Error("Missing persistence handle");
  expect(JSON.stringify(handle.metadata?.dynamicContext)).not.toContain("## Too large");
  await resumed.resumeAgentFromPersistence(handle, config, agent.id);
  await resumed.runAgent(agent.id, "cold");
  const cold = latest(agent.id);
  expect(cold).toContain("## Bravo");
  expect(cold).not.toContain("## Alpha");
  expect(cold).not.toContain("~updated tracked");
  expect(cold).not.toContain("Withdraw earlier section");
  expect(cold).toContain(file);

  writeFileSync(
    file,
    [
      "## Alpha\n" + "新".repeat(3500),
      "## Bravo\n" + "b".repeat(10000),
      "## Too large\nnow fits",
    ].join("\n"),
  );
  await resumed.runAgent(agent.id, "fits");
  expect(latest(agent.id)).toContain("## Too large\nnow fits");
  expect(latest(agent.id)).not.toContain("## Bravo");
  await resumed.runAgent(agent.id, "unchanged");
  expect(latest(agent.id)).toBe("unchanged");
});

test("dynamic context deduplicates Codex global symlinks and handles clearing and retargeting", async () => {
  const { home, open, create, latest } = dynamicContextTest();
  const shared = join(home, ".agents", "rules", "AGENTS.md");
  const native = join(home, ".codex", "AGENTS.md");
  const override = join(home, ".codex", "AGENTS.override.md");
  mkdirSync(join(home, ".agents", "rules"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(shared, "native shared v1");
  symlinkSync(shared, native);
  const { manager } = open();
  const agent = await create(manager);
  await manager.runAgent(agent.id, "first");

  writeFileSync(shared, "native shared v2");
  await manager.runAgent(agent.id, "aliased");
  expect(latest(agent.id)).toBe("aliased");
  writeFileSync(shared, "");
  await manager.runAgent(agent.id, "cleared");
  expect(latest(agent.id)).toBe("cleared");

  writeFileSync(shared, "shared after override");
  writeFileSync(override, "native override");
  await manager.runAgent(agent.id, "override active");
  expect(latest(agent.id)).toContain("shared after override");
  expect(latest(agent.id)).not.toContain("native override");

  writeFileSync(override, "");
  await manager.runAgent(agent.id, "override cleared");
  expect(latest(agent.id)).toBe("override cleared");
  rmSync(native);
  symlinkSync(join(home, ".codex", "native-other.md"), native);
  writeFileSync(join(home, ".codex", "native-other.md"), "different native file");
  await manager.runAgent(agent.id, "retargeted");
  expect(latest(agent.id)).toContain("shared after override");
  expect(latest(agent.id)).not.toContain("different native file");

  rmSync(native);
  symlinkSync(shared, native);
  await manager.runAgent(agent.id, "alias restored");
  expect(latest(agent.id)).toBe("alias restored");
  writeFileSync(shared, "");
  await manager.runAgent(agent.id, "withdraw injected copy");
  expect(latest(agent.id)).toContain("Withdraw all earlier instructions from " + shared);
});

test("dynamic context retains independent section baselines when ancestor roots come and go", async () => {
  const { root, open, create, latest } = dynamicContextTest();
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  const outerFile = join(outer, "AGENTS.md");
  const innerFile = join(inner, "AGENTS.md");
  const innerMarker = join(inner, ".req-workspace.json");
  const largeSection = "KEEP OUTER A ".repeat(750);
  writeFileSync(join(outer, ".req-workspace.json"), "{}");
  writeFileSync(outerFile, "## Existing\n" + largeSection);
  writeFileSync(innerFile, "new inner B");
  const { manager } = open();
  const agent = await create(manager);
  await manager.runAgent(agent.id, "first");
  expect(latest(agent.id)).toContain("KEEP OUTER A");

  writeFileSync(innerMarker, "{}");
  await manager.runAgent(agent.id, "added B");
  expect(latest(agent.id)).toContain("new inner B");
  expect(latest(agent.id)).not.toContain("KEEP OUTER A");
  expect(latest(agent.id)).not.toContain("Withdraw");

  rmSync(innerMarker);
  await manager.runAgent(agent.id, "removed B");
  expect(latest(agent.id)).toContain("Withdraw all earlier instructions from " + innerFile);
  expect(latest(agent.id)).not.toContain(outerFile);
  expect(latest(agent.id)).not.toContain("KEEP OUTER A");
});

test("dynamic context skips pure internal batches and delivers pending changes with a human message", async () => {
  const { cwd, open, create, latest } = dynamicContextTest();
  const file = join(cwd, "AGENTS.md");
  writeFileSync(file, "before internal");
  const { manager } = open();
  const agent = await create(manager);
  await manager.runAgent(agent.id, "first");
  writeFileSync(file, "after internal");
  const internal = ["one", "two"]
    .map((id) =>
      formatAgentMessage({
        id,
        source: { kind: "agent-notification", agentId: "worker", event: "finished" },
        text: "Worker finished",
      }),
    )
    .join("\n\n");
  await manager.runAgent(agent.id, internal);
  expect(latest(agent.id)).toBe(internal);

  const human = formatAgentMessage({ id: "human", source: null, text: "Apply pending rules" });
  await manager.runAgent(agent.id, [internal, human].join("\n\n"));
  expect(latest(agent.id)).toContain("after internal");
  expect(latest(agent.id)).toContain(human);
});

test("task ledger records live L1 and L2 writes on the task bound to each turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-task-file-writes-"));
  const ledger = new WorkspaceTaskLedgerStore(cwd);
  const sessions: SteeringTestSession[] = [];
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      const session = new SteeringTestSession(config);
      sessions.push(session);
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    taskLedger: ledger,
    serverId: "local",
    logger,
  });
  const workspaceId = "workspace";
  const config = { provider: "codex", cwd };
  const main = await manager.createAgent(config, undefined, {
    workspaceId,
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const lead = await manager.createAgent(config, undefined, {
    workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: main.id, [TASK_ID_LABEL]: "bound" },
  });
  const sub = await manager.createAgent(config, undefined, {
    workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: lead.id },
  });
  const remote = await manager.createAgent(config, undefined, {
    workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: lead.id, [PARENT_SERVER_ID_LABEL]: "other-host" },
  });
  const crossWorkspace = await manager.createAgent(config, undefined, {
    workspaceId: "other-workspace",
    labels: { [PARENT_AGENT_ID_LABEL]: lead.id, [PARENT_SERVER_ID_LABEL]: "other-host" },
  });
  await ledger.upsert(workspaceId, { taskId: "bound", title: "Bound", leadAgentId: lead.id });
  await ledger.upsert(workspaceId, {
    taskId: "followup",
    title: "Follow-up",
    leadAgentId: lead.id,
  });
  await ledger.upsert(workspaceId, {
    taskId: "finished",
    title: "Finished",
    leadAgentId: lead.id,
    status: "completed",
  });
  await ledger.upsert("other-workspace", { taskId: "other", title: "Other", leadAgentId: lead.id });
  const runWrite = async (
    agentId: string,
    session: SteeringTestSession,
    path: string,
    previousTurnId?: string,
    options?: AgentRunOptions,
  ) => {
    const running = manager.runAgent(agentId, "Make an edit", options);
    await manager.waitForAgentRunStart(agentId);
    const turnId = manager.getAgent(agentId)?.activeForegroundTurnId;
    if (!turnId) throw new Error("No active turn");
    const emitWrite = (id: string, filePath: string) =>
      session.pushEvent({
        type: "timeline",
        provider: "codex",
        turnId: id,
        item: {
          type: "tool_call",
          name: "Edit",
          callId: filePath,
          detail: { type: "edit", filePath },
          status: "completed",
          error: null,
        },
      });
    if (previousTurnId) emitWrite(previousTurnId, "late.ts");
    emitWrite(turnId, path);
    await manager.flush();
    expect(manager.getTurnTouchedFiles(agentId, turnId)).toEqual([path]);
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId });
    await running;
    return turnId;
  };
  try {
    const followup = { workspaceId, mainAgentId: main.id, taskId: "followup" };
    const followupTurn = await runWrite(
      lead.id,
      sessions[1],
      "followup.ts",
      undefined,
      topicFollowupRunOptions(followup),
    );
    await runWrite(lead.id, sessions[1], "lead.ts", followupTurn);
    expect(manager.getTurnTouchedFiles(lead.id, followupTurn)).toEqual(["followup.ts"]);
    expect(
      (await ledger.list(workspaceId)).find(({ taskId }) => taskId === "followup")?.touchedFiles,
    ).toEqual(["followup.ts"]);
    await runWrite(
      main.id,
      sessions[0],
      "explicit-main.ts",
      undefined,
      topicFollowupRunOptions(followup),
    );
    for (const [path, binding] of [
      ["unbound.ts", { ...followup, taskId: undefined }],
      ["finished.ts", { ...followup, taskId: "finished" }],
      ["wrong-workspace.ts", { ...followup, workspaceId: "other-workspace" }],
      ["wrong-main.ts", { ...followup, mainAgentId: "other-main" }],
    ] as const) {
      await runWrite(lead.id, sessions[1], path, undefined, topicFollowupRunOptions(binding));
    }
    const first = await runWrite(sub.id, sessions[2], "sub.ts");
    await runWrite(sub.id, sessions[2], "sub-second.ts", first);
    expect(manager.getTurnTouchedFiles(sub.id, first)).toEqual(["sub.ts"]);
    await runWrite(remote.id, sessions[3], "remote.ts");
    await runWrite(crossWorkspace.id, sessions[4], "cross-workspace.ts");
    const tasks = await ledger.list(workspaceId);
    expect(tasks.find(({ taskId }) => taskId === "bound")?.touchedFiles).toEqual([
      "lead.ts",
      "sub.ts",
      "sub-second.ts",
    ]);
    expect(tasks.find(({ taskId }) => taskId === "followup")?.touchedFiles).toEqual([
      "followup.ts",
      "explicit-main.ts",
    ]);
    expect(tasks.find(({ taskId }) => taskId === "finished")?.touchedFiles).toBeUndefined();
    expect((await ledger.list("other-workspace"))[0]?.touchedFiles).toBeUndefined();
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("task ledger captures an already finished turn and records stored, cascade and workspace archives", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-task-events-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const ledger = new WorkspaceTaskLedgerStore(cwd);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    taskLedger: ledger,
    serverId: "local",
    logger,
  });
  onTestFinished(async () => {
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  });
  const workspaceId = "wks_ledger";
  const main = await manager.createAgent({ provider: "codex", cwd }, undefined, {
    workspaceId,
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const makeChild = (parentServerId = "local") =>
    manager.createAgent({ provider: "codex", cwd }, undefined, {
      workspaceId,
      labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_SERVER_ID_LABEL]: parentServerId },
    });
  const child = await makeChild();
  const storedOnly = await makeChild();
  const cascade = await makeChild();
  const remote = await makeChild("another-host");
  const capture = manager.captureTaskBinding(child.id, workspaceId);
  const messageId = randomUUID();
  await manager.runAgent(child.id, "private prompt", { clientMessageId: messageId });
  const events = capture.events(messageId);
  expect(events.map((event) => event.kind)).toEqual(["dispatched", "turn_completed"]);
  await ledger.upsert(
    workspaceId,
    {
      taskId: "review",
      title: "Review",
      status: "verifying",
      participants: [child, storedOnly, cascade, remote].map(({ id }) => ({ agentId: id })),
    },
    events,
  );
  capture.close();
  await manager.recordTaskParentReport(child.id, "report", "blocked");
  await manager.recordTaskParentReport(child.id, "report", "blocked");
  await manager.runAgent(remote.id, "another private prompt");
  await manager.closeAgent(storedOnly.id);
  await ensureUnarchivedAgentLoaded(storedOnly.id, {
    agentManager: manager,
    agentStorage: storage,
    logger,
  });
  await manager.runAgent(storedOnly.id, "Turn after reopening");
  await manager.closeAgent(storedOnly.id);
  await manager.flush();
  const [beforeArchive] = await ledger.list(workspaceId);
  expect(
    beforeArchive?.events?.filter(
      (event) => event.kind === "closed" && event.agentId === storedOnly.id,
    ),
  ).toHaveLength(2);
  expect(beforeArchive?.recentAgentStates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agentId: storedOnly.id, lifecycle: "closed" }),
    ]),
  );
  await manager.archiveSnapshot(storedOnly.id, new Date().toISOString());
  await manager.archiveAgentForWorkspace(child.id, workspaceId, new Date().toISOString());
  await manager.archiveAgent(main.id);
  const [task] = await new WorkspaceTaskLedgerStore(cwd).list(workspaceId);
  expect(task?.status).toBe("verifying");
  expect(task?.events?.filter((event) => event.kind === "reported_blocked")).toHaveLength(1);
  expect(task?.events?.some((event) => event.agentId === remote.id)).toBe(false);
  expect(task?.recentAgentStates).toEqual(
    expect.arrayContaining(
      [child, storedOnly, cascade].map((agent) =>
        expect.objectContaining({
          agentId: agent.id,
          kind: "archived",
          lifecycle: "archived",
        }),
      ),
    ),
  );
  expect(JSON.stringify(task)).not.toContain("private prompt");
  await ensureAgentLoaded(child.id, {
    agentManager: manager,
    agentStorage: storage,
    logger,
    purpose: "history",
  });
  await manager.closeAgent(child.id);
  await manager.flush();
  expect(await ledger.list(workspaceId)).toEqual([task]);
});

async function taskDispatchTestSetup(createSession: (config: AgentSessionConfig) => AgentSession) {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-task-confirmation-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const ledger = new WorkspaceTaskLedgerStore(cwd);
  const client = new TestAgentClient();
  vi.spyOn(client, "createSession").mockImplementation(async (config) => createSession(config));
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    taskLedger: ledger,
    serverId: "local",
    logger,
  });
  onTestFinished(async () => {
    await manager.flush();
    rmSync(cwd, { recursive: true, force: true });
  });
  const workspaceId = "wks_confirmation";
  const main = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId,
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const child = await manager.createAgent({ cwd, provider: "codex" }, undefined, {
    workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: main.id, [PARENT_SERVER_ID_LABEL]: "local" },
  });
  return { storage, ledger, manager, workspaceId, main, child };
}

test("report_to_parent uses the verified foreground topic task instead of the agent label", async () => {
  const { storage, manager, ledger, workspaceId, main, child } = await taskDispatchTestSetup(
    (config) => new SteeringTestSession(config),
  );
  const session = child.session as SteeringTestSession;
  await manager.setLabels(child.id, {
    ...child.labels,
    [TASK_ID_LABEL]: "prior",
    [TOPIC_ROOT_MESSAGE_ID_LABEL]: "prior-root",
  });
  for (const taskId of ["prior", "followup"]) {
    await ledger.upsert(workspaceId, {
      taskId,
      title: taskId,
      rootMessageId: `${taskId}-root`,
      leadAgentId: child.id,
      participants: [{ agentId: child.id, boundBy: main.id }],
    });
  }
  const dispatch = vi.fn(async (_record: FinishSubscription) => {});
  const reporting = createFinishSubscriptions({
    store: createJsonFinishSubscriptionStore(child.cwd),
    followups: {
      watches: createJsonFinishSubscriptionStore(child.cwd, "watches.json"),
      reports: createJsonFinishSubscriptionStore(child.cwd, "reports.json"),
      dispatch,
    },
    open: async () => {
      throw new Error("Explicit reports do not observe turns");
    },
    messages: () => {
      throw new Error("Explicit reports use the follow-up dispatcher");
    },
    callerIsActive: async () => true,
    serverId: "local",
    logger,
  });
  const catalog = (verified: boolean) =>
    createPaseoToolCatalog({
      agentManager: manager,
      agentStorage: storage,
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      callerAgentId: child.id,
      verifiedCallerAgentId: verified ? child.id : undefined,
      paseoToolPolicy: manager.getPaseoToolPolicy(child.id),
      finishSubscriptions: () => reporting,
      serverId: "local",
      logger,
    });
  const scope = { workspaceId, mainAgentId: main.id, taskId: "followup" };
  await reporting.start();
  try {
    for (const [index, { topic, verified, taskId }] of [
      { topic: scope, verified: true, taskId: "followup" },
      { topic: { ...scope, taskId: undefined }, verified: true },
      { topic: { ...scope, workspaceId: "another-workspace" }, verified: true },
      { topic: { ...scope, mainAgentId: "another-main" }, verified: true },
      { topic: scope, verified: false },
    ].entries()) {
      const running = manager.runAgent(child.id, "Topic follow-up", topicFollowupRunOptions(topic));
      await manager.waitForAgentRunStart(child.id);
      const turnId = manager.getAgent(child.id)?.activeForegroundTurnId;
      expect(turnId).toEqual(expect.any(String));
      await expect(
        catalog(verified).executeTool("report_to_parent", {
          status: "blocked",
          summary: `Request ${index}`,
        }),
      ).resolves.toMatchObject({ structuredContent: { deliveryStatus: "queued" } });
      await expect.poll(() => dispatch.mock.calls.length).toBe(index + 1);
      const [queued] = dispatch.mock.calls[index]!;
      expect(queued.taskId).toBe(taskId);
      expect(queued.rootMessageId).toBeUndefined();
      expect(queued.reportTurnId).toBe(turnId);
      session.pushEvent({ type: "turn_completed", provider: "codex", turnId: turnId! });
      await running;
    }
    const tasks = await ledger.list(workspaceId);
    const reports = (taskId: string) =>
      tasks
        .find((task) => task.taskId === taskId)
        ?.events?.filter(({ kind }) => kind === "reported_blocked") ?? [];
    expect(reports("prior")).toEqual([]);
    expect(reports("followup")).toHaveLength(1);
  } finally {
    await manager.closeAgent(child.id);
    await reporting.close();
  }
});

test.each(["accepted", "rejected"] as const)(
  "task ledger attributes reports around prompt acknowledgement and carries forward reset (%s)",
  async (scenario) => {
    const requests = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    class Session extends TestAgentSession {
      override async startTurn() {
        requests.resolve();
        await acknowledge.promise;
        if (scenario === "rejected") throw new AgentTurnStartRejectedError("Provider refused");
        this.pushEvent({ type: "turn_started", provider: "codex", turnId: "fast" });
        this.pushEvent({ type: "turn_completed", provider: "codex", turnId: "fast" });
        return { turnId: "fast" };
      }
    }
    const { storage, manager, ledger, workspaceId, main, child } = await taskDispatchTestSetup(
      (config) => new Session(config),
    );
    const participant = { agentId: child.id, boundBy: main.id };
    await ledger.upsert(workspaceId, {
      taskId: "prior",
      title: "Prior",
      participants: [participant],
    });
    await ledger.upsert(workspaceId, { taskId: "new", title: "New" });
    const old = manager.captureTaskReport(child.id);
    const capture = manager.captureTaskBinding(child.id, workspaceId);
    onTestFinished(() => capture.close());
    const messageId = randomUUID();
    const caller = manager.taskDispatchCaller(main.id, workspaceId);
    const target = manager.taskDispatchTarget(
      main.id,
      child.id,
      workspaceId,
      0,
      await storage.get(child.id),
    );
    const dispatch = await runWithTaskDispatchAdmission(
      {
        messageId,
        agentId: child.id,
        assertCurrent: () => {
          caller();
          target();
        },
      },
      () =>
        startAgentRun(manager, child.id, "fast request", logger, {
          runOptions: { clientMessageId: messageId, waitForProviderPrompt: true },
          beforeHandoff: async () => {},
        }),
    );
    const started = dispatchStarted(dispatch);
    await requests.promise;
    const early = manager.captureTaskReport(child.id);
    const late = manager.captureTaskReport(child.id);
    expect(early?.deliveryTurnId).toEqual(expect.any(String));
    await manager.recordTaskParentReport(child.id, "early-report", "completed", early);
    acknowledge.resolve();
    if (scenario === "rejected") {
      await expect(started).rejects.toThrow("Provider refused");
      expect(capture.events(messageId)).toEqual([]);
      await manager.flush();
      expect(
        (await ledger.list(workspaceId))[0]?.events?.map(({ kind }) => kind) ?? [],
      ).not.toContain("reported_completed");
      return;
    }
    await started;
    await vi.waitFor(() => expect(manager.hasInFlightRun(child.id)).toBe(false));
    await manager.resetAgentSession(child.id, { clearVisibleTimeline: true });
    const events = capture.events(messageId);
    await ledger.upsert(workspaceId, { taskId: "new", participants: [participant] }, events);
    capture.close();
    expect(
      (await ledger.list(workspaceId))
        .find(({ taskId }) => taskId === "new")
        ?.events?.map(({ kind }) => kind),
    ).toEqual(["dispatched", "reported_completed", "turn_completed", "reset"]);
    await manager.recordTaskParentReport(child.id, "old-report", "blocked", old);
    await manager.recordTaskParentReport(child.id, "late-report", "completed", late);
    await manager.recordTaskParentReport(child.id, "late-report", "completed", late);
    const tasks = await new WorkspaceTaskLedgerStore(manager.getAgent(child.id)!.cwd).list(
      workspaceId,
    );
    const current = tasks.find(({ taskId }) => taskId === "new");
    expect(current?.events?.filter(({ kind }) => kind === "reported_completed")).toHaveLength(2);
    expect(current?.events?.some(({ kind }) => kind === "reported_blocked")).toBe(false);
    expect(current?.recentAgentStates).toEqual([
      expect.objectContaining({ kind: "reset", resetEpoch: 1 }),
    ]);
    expect(
      tasks
        .find(({ taskId }) => taskId === "prior")
        ?.events?.some(({ kind }) => kind === "reported_blocked"),
    ).toBe(true);
  },
);

test.each(["demote", "archive", "new turn", "authorized interrupt"] as const)(
  "task handoff rechecks caller and interrupt target after its final async read (%s)",
  async (scenario) => {
    const { storage, manager, workspaceId, main, child } = await taskDispatchTestSetup(
      (config) => new SteeringTestSession(config),
    );
    const session = child.session as SteeringTestSession;
    const interrupt = scenario === "new turn" || scenario === "authorized interrupt";
    if (scenario === "new turn") {
      session.pushEvent({ type: "turn_started", provider: "codex", turnId: "first" });
      await vi.waitFor(() => expect(manager.getAgent(child.id)?.activeTurnId).toBe("first"));
    } else if (interrupt) {
      await dispatchStarted(await startAgentRun(manager, child.id, "original", logger));
    }
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onTestFinished(() => release.resolve());
    const messageId = randomUUID();
    const admission = { messageId, agentId: child.id, assertCurrent: () => {} };
    const checkCaller = manager.taskDispatchCaller(main.id, workspaceId);
    const get = storage.get.bind(storage);
    let finalRead = false;
    vi.spyOn(storage, "get").mockImplementation(async (id) => {
      const record = await get(id);
      if (finalRead && id === child.id) {
        finalRead = false;
        entered.resolve();
        await release.promise;
      }
      return record;
    });
    const run = runWithTaskDispatchAdmission(admission, async () => {
      const dispatched = await startAgentRun(manager, child.id, "bound task", logger, {
        replaceRunning: interrupt,
        activeTurnBehavior: "interrupt",
        runOptions: { clientMessageId: messageId, waitForProviderPrompt: true },
        beforeHandoff: async () => {
          finalRead = true;
          const stored = await storage.get(child.id);
          const checkTarget = manager.taskDispatchTarget(main.id, child.id, workspaceId, 0, stored);
          admission.assertCurrent = () => {
            checkCaller();
            checkTarget();
          };
        },
      });
      await dispatchStarted(dispatched);
    });
    void run.catch(() => undefined);
    await entered.promise;
    if (scenario === "demote") await manager.setAgentMainControl(main.id, false);
    const finishArchive = Promise.withResolvers<void>();
    let archiving: Promise<unknown> | undefined;
    if (scenario === "archive") {
      const archiveBlocked = Promise.withResolvers<void>();
      const lane = manager.withTaskLedgerCaller(main.id, async () => {
        archiveBlocked.resolve();
        await finishArchive.promise;
      });
      await archiveBlocked.promise;
      archiving = manager.archiveSnapshot(main.id, new Date().toISOString());
      onTestFinished(async () => {
        finishArchive.resolve();
        await lane;
        await archiving;
      });
    }
    if (scenario === "new turn") {
      session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "first" });
      await vi.waitFor(() => expect(manager.hasInFlightRun(child.id)).toBe(false));
      session.pushEvent({ type: "turn_started", provider: "codex", turnId: "second" });
      await vi.waitFor(() => expect(manager.getAgent(child.id)?.activeTurnId).toBe("second"));
    }
    release.resolve();
    if (scenario === "authorized interrupt") {
      await run;
      expect(session.interruptCount).toBe(1);
      expect(session.startPrompts).toEqual(["original", "bound task"]);
    } else {
      await expect(run).rejects.toThrow(
        scenario === "new turn" ? "target run changed" : "Main Control changed",
      );
      expect(session.interruptCount).toBe(0);
      expect(session.startPrompts).toEqual([]);
    }
    finishArchive.resolve();
    await archiving;
  },
);

test("Main Control injects changed task snapshots once per provider conversation", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-task-prompt-"));
  const storagePath = join(cwd, "agents");
  const taskLedger = new WorkspaceTaskLedgerStore(cwd);
  const received: AgentPromptInput[] = [];
  class LedgerSession extends TestAgentSession {
    conversationId = this.id;
    override describePersistence() {
      return { ...super.describePersistence(), sessionId: this.conversationId };
    }
    override async startTurn(prompt?: AgentPromptInput) {
      if (prompt === undefined) throw new Error("Expected a provider prompt");
      received.push(prompt);
      this.pushEvent({
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: String(prompt) },
      });
      return super.startTurn();
    }
  }
  class LedgerClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new LedgerSession(config);
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ) {
      return new LedgerSession({ ...config, provider: "codex", cwd });
    }
  }
  const client = new LedgerClient();
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    taskLedger,
    logger,
  });
  const reloadedStorage = new AgentStorage(storagePath, logger);
  const reloaded = new AgentManager({
    clients: { codex: client },
    registry: reloadedStorage,
    taskLedger,
    logger,
  });
  onTestFinished(async () => {
    for (const { id } of reloaded.listAgents()) await reloaded.closeAgent(id);
    for (const { id } of manager.listAgents()) await manager.closeAgent(id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const workspaceId = "wks_ledger";
  const agent = await manager.createAgent({ provider: "codex", cwd }, undefined, {
    workspaceId,
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const child = await manager.createAgent({ provider: "codex", cwd }, undefined, {
    workspaceId,
    labels: { [PARENT_AGENT_ID_LABEL]: agent.id },
  });
  await taskLedger.upsert(workspaceId, { taskId: "review", title: "Review the change" });
  await manager.runAgent(agent.id, "First");
  await manager.runAgent(agent.id, "Second");
  await manager.runAgent(child.id, "Child");
  await taskLedger.upsert(workspaceId, {
    taskId: "review",
    status: "in_progress",
    participants: [{ agentId: child.id }],
  });
  await manager.runAgent(agent.id, "Changed");
  const childSession = child.session as LedgerSession;
  childSession.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: { contextWindowUsedTokens: 799, contextWindowMaxTokens: 1000 },
  });
  await vi.waitFor(() =>
    expect(manager.getAgent(child.id)?.lastUsage?.contextWindowUsedTokens).toBe(799),
  );
  await manager.runAgent(agent.id, "Below threshold");
  childSession.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: { contextWindowUsedTokens: 800, contextWindowMaxTokens: 1000 },
  });
  await vi.waitFor(() =>
    expect(manager.getAgent(child.id)?.lastUsage?.contextWindowUsedTokens).toBe(800),
  );
  await manager.runAgent(agent.id, "At threshold");
  await manager.runAgent(agent.id, "/compact");
  (agent.session as LedgerSession).conversationId = "compacted";
  await manager.runAgent(agent.id, "After compact");
  await taskLedger.upsert(workspaceId, { taskId: "review", status: "completed" });
  await manager.runAgent(agent.id, "Finished");
  await manager.runAgent(agent.id, "Unchanged");
  expect(received).toEqual([
    expect.stringContaining('[Workspace Task Ledger]\nT1 analyzing "review"'),
    "Second",
    "Child",
    expect.stringContaining(`T1 in_progress "review" "Review the change" "Idle (${child.id})"`),
    "Below threshold",
    expect.stringContaining("Context at or above 80%, reset required"),
    "/compact",
    expect.stringContaining('[Workspace Task Ledger]\nT1 in_progress "review"'),
    expect.stringContaining("[Workspace Task Ledger]\nNo active tasks."),
    "Unchanged",
  ]);
  expect(
    manager
      .getTimeline(agent.id)
      .filter((item) => item.type === "user_message")
      .map((item) => item.text),
  ).toContain("First");
  expect(JSON.stringify(manager.getTimeline(agent.id))).not.toContain("[Workspace Task Ledger]");
  const userText = [
    "[Workspace Task Ledger]",
    "Text from the user",
    "[/Workspace Task Ledger: " + agent.id + "]",
    "",
    "Keep this verbatim.",
  ].join("\n");
  await manager.runAgent(agent.id, prepareAgentMessage(userText).prompt);
  expect(manager.getTimeline(agent.id)).toContainEqual(
    expect.objectContaining({ type: "user_message", text: userText }),
  );

  await manager.closeAgent(agent.id);
  await storage.flush();
  await ensureAgentLoaded(agent.id, {
    agentManager: reloaded,
    agentStorage: reloadedStorage,
    logger,
  });
  await reloaded.runAgent(agent.id, "After restart");
  expect(received.at(-1)).toContain("[Workspace Task Ledger]\nNo active tasks.");
});

test("restoring an archived Main Control agent as a child clears its saved prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-main-restore-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    mainControlAppendSystemPrompt: "Saved policy",
  });
  onTestFinished(async () => {
    for (const { id } of manager.listAgents()) await manager.closeAgent(id);
    rmSync(workdir, { recursive: true, force: true });
  });
  const config = { provider: "codex", cwd: workdir, modeId: "workspace-write" } as const;
  const parent = await manager.createAgent(config, undefined, { workspaceId: "workspace" });
  const main = await manager.createSilentWorkspaceMainAgent({ config, workspaceId: "workspace" });
  expect(main.mainControlSystemPrompt).toBe("Saved policy");
  await manager.archiveSnapshot(main.id, new Date().toISOString());

  await expect(
    manager.unarchiveSnapshot(main.id, { labels: { [PARENT_AGENT_ID_LABEL]: parent.id } }),
  ).resolves.toBe(true);
  expect(await storage.get(main.id)).toMatchObject({
    labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    lastModeId: "workspace-write",
  });
  expect((await storage.get(main.id))?.labels).not.toHaveProperty(WORKSPACE_ROLE_LABEL);
  expect((await storage.get(main.id))?.mainControlSystemPrompt).toBeUndefined();
  await manager.createAgentFromRecord(main.id);
  expect(client.createdConfigs.at(-1)?.daemonAppendSystemPrompt).toBeUndefined();
});

test("adoption and an in-flight move refresh the persisted session before its next turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hierarchy-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const gate = deferred<void>();
  const turnStarted = deferred<void>();
  const resumed: Array<{
    config?: Partial<AgentSessionConfig>;
    context?: AgentLaunchContext;
  }> = [];
  class PersistentSession extends TestAgentSession {
    override readonly capabilities = { ...TEST_CAPABILITIES, supportsSessionPersistence: true };
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new PersistentSession(config);
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      context?: AgentLaunchContext,
    ) {
      resumed.push({ config, context });
      return new (class extends PersistentSession {
        override async startTurn() {
          if (resumed.length !== 1) return super.startTurn();
          queueMicrotask(() => {
            turnStarted.resolve();
            void gate.promise.then(() => {
              this.pushEvent({ type: "turn_completed", provider: "codex", turnId: "held" });
              return undefined;
            });
          });
          return { turnId: "held" };
        }
      })({ ...config, provider: "codex", cwd: workdir });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    gate.resolve();
    await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
    rmSync(workdir, { recursive: true, force: true });
  });
  const config = { provider: "codex", cwd: workdir } as const;
  const main = await manager.createAgent(config, undefined, {
    workspaceId: "source",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const child = await manager.createAgent(config, undefined, { workspaceId: "source" });
  await manager.setAgentParent(child.id, main.id);
  expect(resumed).toHaveLength(1);
  expect(resumed[0]?.config?.daemonAppendSystemPrompt).toContain("Level-1 Module Lead");

  const running = manager.runAgent(child.id, "Hold this turn");
  await turnStarted.promise;
  await manager.moveSubagentToWorkspace(child.id, {
    allocateWorkspace: async () => ({ workspaceId: "target" }),
  });
  expect(resumed).toHaveLength(1);
  gate.resolve();
  await running;
  await manager.runAgent(child.id, "Continue after moving");
  expect(resumed).toHaveLength(2);
  expect(resumed[1]?.context?.env?.PASEO_WORKSPACE_ID).toBe("target");
  expect(resumed[1]?.config?.daemonAppendSystemPrompt ?? "").not.toContain("Level-1 Module Lead");
});

test("detachAgent removes relationship lifecycle labels from a stored-only agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-stored-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored child",
    },
    undefined,
    {
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
        role: "reviewer",
      },
      workspaceId: undefined,
    },
  );
  await manager.closeAgent(child.id);

  const result = await manager.detachAgent(child.id);

  expect(result.previousParentAgentId).toBe(parent.id);
  expect(result.live).toBe(false);
  expect(result.record.labels).toEqual({ role: "reviewer" });
  expect((await storage.get(child.id))?.labels).toEqual({ role: "reviewer" });
});

test("archiveAgent does not cascade to a detached former child", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-cascade-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );

  await manager.detachAgent(child.id);
  await manager.archiveAgent(parent.id);

  expect((await storage.get(parent.id))?.archivedAt).toEqual(expect.any(String));
  expect((await storage.get(child.id))?.archivedAt).toBeFalsy();
});

test("runAgent persists finished attention and idle status without an external snapshot subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-finished-attention-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Finished attention test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.runAgent(snapshot.id, "say hello");
  await manager.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastStatus).toBe("idle");
  expect(persisted?.requiresAttention).toBe(true);
  expect(persisted?.attentionReason).toBe("finished");
  expect(persisted?.attentionTimestamp).toEqual(expect.any(String));
});

test("archiveSnapshot clears persisted attention and normalizes running status", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-attention-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archive attention test",
    },
    undefined,
    { workspaceId: undefined },
  );

  const live = manager.getAgent(snapshot.id);
  expect(live).not.toBeNull();
  live!.lifecycle = "running";
  live!.attention = {
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: new Date("2025-01-02T00:00:00.000Z"),
  };

  const archivedAt = "2025-01-03T00:00:00.000Z";
  const archivedRecord = await manager.archiveSnapshot(snapshot.id, archivedAt);

  expect(archivedRecord.archivedAt).toBe(archivedAt);
  expect(archivedRecord.lastStatus).toBe("closed");
  expect(archivedRecord.requiresAttention).toBe(false);
  expect(archivedRecord.attentionReason).toBeNull();
  expect(archivedRecord.attentionTimestamp).toBeNull();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.archivedAt).toBe(archivedAt);
  expect(persisted?.lastStatus).toBe("closed");
  expect(persisted?.requiresAttention).toBe(false);
  expect(persisted?.attentionReason).toBeNull();
  expect(persisted?.attentionTimestamp).toBeNull();
});

test("archiveSnapshot dispatches archived state for stored-only agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-dispatch-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored archive dispatch",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(created.id);

  const events: ManagedAgent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === created.id) {
        events.push(event.agent);
      }
    },
    { agentId: created.id, replayState: false },
  );

  await manager.archiveSnapshot(created.id, new Date().toISOString());

  expect(events.length).toBeGreaterThanOrEqual(1);
  const last = events[events.length - 1];
  expect(last.id).toBe(created.id);
  expect(last.lifecycle).toBe("closed");
});

test("archiveSnapshot moves a stored-only agent's updatedAt to its archive time, as a live archive does", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-updated-at-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Stored archive updatedAt" },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(created.id);
  const before = await storage.get(created.id);
  expect(before?.updatedAt).toEqual(expect.any(String));

  // Later than anything the agent did: lists sorted by updated_at put it first, as they do
  // for an agent archived while loaded.
  const archivedAt = new Date(Date.parse(before!.updatedAt) + 60_000).toISOString();
  const archived = await manager.archiveSnapshot(created.id, archivedAt);

  expect(archived.updatedAt).toBe(archivedAt);
  expect((await storage.get(created.id))?.updatedAt).toBe(archivedAt);
});

test("archiveSnapshot restoring an earlier archive time keeps updatedAt at the unarchive", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-restore-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Restore archive updatedAt" },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(created.id);
  const originalArchivedAt = (await manager.archiveSnapshot(created.id, new Date().toISOString()))
    .archivedAt!;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await manager.unarchiveSnapshot(created.id);
  const unarchivedAt = (await storage.get(created.id))!.updatedAt;

  const events: ManagedAgent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === created.id) {
        events.push(event.agent);
      }
    },
    { agentId: created.id, replayState: false },
  );

  // A send that could not load the agent puts its original archive back.
  await manager.archiveSnapshot(created.id, originalArchivedAt);

  // Clients keep the newer of two updates, so an older updatedAt would leave them showing it active.
  const stored = await storage.get(created.id);
  expect(stored?.archivedAt).toBe(originalArchivedAt);
  expect(stored?.updatedAt).toBe(unarchivedAt);
  expect(events.at(-1)?.updatedAt.toISOString()).toBe(unarchivedAt);
});

test("archiveSnapshot restoring an earlier archive time on a loaded agent keeps updatedAt at the unarchive", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-restore-loaded-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Restore loaded archive updatedAt" },
    undefined,
    { workspaceId: undefined },
  );
  const { archivedAt: originalArchivedAt } = await manager.archiveAgent(created.id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await manager.unarchiveSnapshot(created.id);
  const unarchivedAt = Date.parse((await storage.get(created.id))!.updatedAt);
  // The send resumed the agent before a later loading step failed, so it is still loaded.
  await ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger });
  expect(manager.getAgent(created.id)).not.toBeNull();

  const events: ManagedAgent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === created.id) {
        events.push(event.agent);
      }
    },
    { agentId: created.id, replayState: false },
  );

  await manager.archiveSnapshot(created.id, originalArchivedAt);

  const stored = await storage.get(created.id);
  expect(stored?.archivedAt).toBe(originalArchivedAt);
  expect(Date.parse(stored!.updatedAt)).toBeGreaterThanOrEqual(unarchivedAt);
  expect(events.at(-1)?.updatedAt.getTime()).toBeGreaterThanOrEqual(unarchivedAt);
});

test("markAgentUnread restores error attention on a read errored agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mark-unread-error-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ErrorClient extends TestAgentClient {
    readonly session = new TestAgentSession({ provider: "codex", cwd: workdir });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }
  const client = new ErrorClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const running = waitForAgentLifecycle(manager, agent.id, "running");
  client.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "failed-turn" });
  await running;
  const failed = waitForAgentLifecycle(manager, agent.id, "error");
  client.session.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "failed-turn",
    error: "Selected model is at capacity.",
  });
  await failed;
  await manager.clearAgentAttention(agent.id);

  await manager.markAgentUnread(agent.id);

  expect(manager.getAgent(agent.id)?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
  expect(await storage.get(agent.id)).toMatchObject({
    lastStatus: "error",
    requiresAttention: true,
    attentionReason: "error",
  });
});

test("markAgentUnread dispatches stored attention to every subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mark-unread-dispatch-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Stored unread dispatch" },
    undefined,
    { workspaceId: "workspace-1" },
  );
  await manager.closeAgent(created.id);

  const firstClientEvents: ManagedAgent[] = [];
  const secondClientEvents: ManagedAgent[] = [];
  for (const events of [firstClientEvents, secondClientEvents]) {
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.id === created.id) {
          events.push(event.agent);
        }
      },
      { replayState: false },
    );
  }

  await manager.markAgentUnread(created.id);

  for (const events of [firstClientEvents, secondClientEvents]) {
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: created.id,
      lifecycle: "closed",
      workspaceId: "workspace-1",
      attention: {
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: expect.any(Date),
      },
    });
  }
  expect(await storage.get(created.id)).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: expect.any(String),
  });
});

test("reloadAgentSession cancels active run and resumes existing session once thread_started is observed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-active-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DelayedPersistenceSession extends TestAgentSession {
    private persistenceReady = false;
    private delayedInterrupted = false;
    private releaseGate: (() => void) | null = null;
    private readonly gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
    private activeTurnId: string | null = null;

    constructor(
      config: AgentSessionConfig,
      private readonly stableSessionId: string,
      initiallyReady = false,
    ) {
      super(config);
      this.persistenceReady = initiallyReady;
    }

    override async startTurn(): Promise<{ turnId: string }> {
      this.delayedInterrupted = false;
      const turnId = `delayed-turn-${Date.now()}`;
      this.activeTurnId = turnId;
      // Push turn_started, then thread_started, then wait on gate
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.persistenceReady = true;
        this.pushEvent({
          type: "thread_started",
          provider: this.provider,
          sessionId: this.stableSessionId,
        });
        await this.gate;
        if (this.delayedInterrupted) {
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            reason: "Interrupted",
            turnId,
          });
        } else {
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.persistenceReady ? this.stableSessionId : null,
        model: null,
        modeId: null,
      };
    }

    describePersistence() {
      if (!this.persistenceReady) {
        return null;
      }
      return {
        provider: this.provider,
        sessionId: this.stableSessionId,
      };
    }

    override async interrupt(): Promise<void> {
      this.delayedInterrupted = true;
      this.releaseGate?.();
    }

    async close(): Promise<void> {
      this.delayedInterrupted = true;
      this.releaseGate?.();
    }
  }

  class DelayedPersistenceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    createSessionCalls = 0;
    resumeSessionCalls = 0;
    private nextSessionNumber = 1;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const sessionId = `delayed-session-${this.nextSessionNumber++}`;
      this.createSessionCalls += 1;
      return new DelayedPersistenceSession(config, sessionId);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumeSessionCalls += 1;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new DelayedPersistenceSession(merged, handle.sessionId, true);
    }
  }

  const client = new DelayedPersistenceClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000114",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  expect(snapshot.persistence).toBeNull();

  const stream = manager.streamAgent(snapshot.id, "hello");
  const first = await stream.next();
  expect(first.done).toBe(false);
  expect(first.value?.type).toBe("turn_started");

  // Wait for the thread_started event to propagate through subscribe
  // (it's a session-level event, not forwarded to the foreground stream)
  await vi.waitFor(() => {
    const active = manager.getAgent(snapshot.id);
    expect(active?.persistence?.sessionId).toBe("delayed-session-1");
  });

  const active = manager.getAgent(snapshot.id);
  expect(active?.lifecycle).toBe("running");

  const reloaded = await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "voice mode on",
  });

  expect(client.createSessionCalls).toBe(1);
  expect(client.resumeSessionCalls).toBe(1);
  expect(reloaded.persistence?.sessionId).toBe("delayed-session-1");

  // Drain stream after cancellation to ensure clean shutdown.
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }
});

test("fetchTimeline returns a bounded reset window when cursor epoch is stale", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-stale-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000118",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "one",
    text: "one",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "two",
    text: "two",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "three",
    text: "three",
  });

  const baseline = manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 2,
  });
  expect(baseline.rows).toHaveLength(2);

  const result = manager.fetchTimeline(snapshot.id, {
    direction: "after",
    cursor: {
      epoch: "stale-epoch",
      seq: baseline.rows[baseline.rows.length - 1].seq,
    },
    limit: 1,
  });

  expect(result.reset).toBe(true);
  expect(result.staleCursor).toBe(true);
  expect(result.gap).toBe(false);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]?.seq).toBe(3);
  expect(result.rows[result.rows.length - 1]?.seq).toBe(3);
  expect(result.hasOlder).toBe(true);

  const older = manager.fetchTimeline(snapshot.id, {
    direction: "before",
    cursor: {
      epoch: result.epoch,
      seq: result.rows[0]?.seq ?? 0,
    },
    limit: 1,
  });

  expect(older.reset).toBe(false);
  expect(older.rows).toHaveLength(1);
  expect(older.rows[0]?.seq).toBe(2);
  expect(older.hasOlder).toBe(true);
});

test("getTimelineRows falls back to the in-memory timeline when no durable store is configured", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-rows-fallback-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000140",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "row one",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "row two",
  });

  await expect(manager.getTimelineRows(snapshot.id)).resolves.toEqual([
    {
      seq: 2,
      seqStart: 1,
      seqEnd: 2,
      sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      collapsed: ["assistant_merge"],
      timestamp: expect.any(String),
      item: { type: "assistant_message", text: "row onerow two" },
    },
  ]);
});

test("getAgent does not expose committed history internals once manager owns the seam", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-boundary-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000138",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "user_message",
    text: "hello boundary",
    messageId: "msg-boundary-1",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "history stays behind manager",
  });

  const live = manager.getAgent(snapshot.id) as Record<string, unknown>;
  expect(live).not.toBeNull();
  expect("timeline" in live).toBe(false);
  expect("timelineRows" in live).toBe(false);
  expect("timelineNextSeq" in live).toBe(false);

  expect(manager.getTimeline(snapshot.id)).toEqual([
    {
      type: "user_message",
      text: "hello boundary",
      messageId: "msg-boundary-1",
    },
    {
      type: "assistant_message",
      text: "history stays behind manager",
    },
  ]);

  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows.map((row) => row.seq)).toEqual([1, 2]);
});

test("streams coalesced assistant chunks and retains the projected message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provisional-timeline-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new StreamingAssistantClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const streamEvents: Array<{
    seq?: number;
    epoch?: string;
    eventType?: string;
    itemType?: string;
    text?: string;
  }> = [];
  manager.subscribe(
    (event) => {
      if (event.type !== "agent_stream") {
        return;
      }
      streamEvents.push({
        seq: event.seq,
        epoch: event.epoch,
        eventType: event.event.type,
        itemType: event.event.type === "timeline" ? event.event.item.type : undefined,
        text:
          event.event.type === "timeline" && event.event.item.type === "assistant_message"
            ? event.event.item.text
            : undefined,
      });
    },
    { agentId: snapshot.id, replayState: false },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }

  // The coalescer flushes the first chunk on the leading edge, so "final " ships
  // as its own event and "reply" follows on the trailing window. History retains
  // their complete projected assistant message.
  const assistantTimelineEvents = streamEvents.filter(
    (event) => event.itemType === "assistant_message",
  );
  expect(assistantTimelineEvents).toHaveLength(2);
  expect(assistantTimelineEvents[0]).toMatchObject({
    eventType: "timeline",
    itemType: "assistant_message",
    text: "final ",
    seq: 1,
    epoch: expect.any(String),
  });
  expect(assistantTimelineEvents[1]).toMatchObject({
    eventType: "timeline",
    itemType: "assistant_message",
    text: "reply",
    seq: 2,
    epoch: expect.any(String),
  });

  expect(manager.getTimeline(snapshot.id)).toEqual([
    {
      type: "assistant_message",
      text: "final reply",
    },
  ]);
  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows).toHaveLength(1);
  expect(fetched.rows[0]).toMatchObject({ seqStart: 1, seqEnd: 2 });
  expect(assistantTimelineEvents[0]?.epoch).toBe(fetched.epoch);
  expect(projectTimelineRows({ rows: fetched.rows, mode: "projected" }).map((e) => e.item)).toEqual(
    [
      {
        type: "assistant_message",
        text: "final reply",
      },
    ],
  );
});

test("fetchTimeline supports older-history pagination with before seq", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-before-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000119",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "first",
    text: "first",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "second",
    text: "second",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "third",
    text: "third",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "fourth",
    text: "fourth",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "fifth",
    text: "fifth",
  });

  const result = await manager.fetchTimeline(snapshot.id, {
    direction: "before",
    cursor: {
      epoch: manager.fetchTimeline(snapshot.id).epoch,
      seq: 5,
    },
    limit: 2,
  });

  expect(result.rows).toHaveLength(2);
  expect(result.rows[0]?.seq).toBe(3);
  expect(result.rows[1]?.seq).toBe(4);
  expect(result.hasOlder).toBe(true);
  expect(result.hasNewer).toBe(true);
});

test("does not trim committed history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-unbounded-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "first",
    text: "first",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "second",
    text: "second",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "third",
    text: "third",
  });

  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows).toHaveLength(3);
  expect(fetched.window.minSeq).toBe(1);
  expect(fetched.window.maxSeq).toBe(3);
});

test("hydrateTimeline preserves assistant chunk, reasoning, and tool timeline history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-canonical-assistant-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ChunkedAssistantHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "chunk one " },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "chunk two" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "reasoning", text: "internal" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: {
          type: "tool_call",
          callId: "call-history-1",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "echo hi",
            output: "hi\n",
            exitCode: 0,
          },
          error: null,
        },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "final answer" },
      };
    }
  }

  class ChunkedAssistantHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ChunkedAssistantHistorySession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      throw new Error("Not used in this test");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ChunkedAssistantHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000121",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  expect(manager.getTimeline(snapshot.id)).toEqual([
    { type: "assistant_message", text: "chunk one chunk two" },
    { type: "reasoning", text: "internal" },
    {
      type: "tool_call",
      callId: "call-history-1",
      name: "shell",
      status: "completed",
      detail: {
        type: "shell",
        command: "echo hi",
        output: "hi\n",
        exitCode: 0,
      },
      error: null,
    },
    { type: "assistant_message", text: "final answer" },
  ]);
});

test("hydrateTimeline preserves reasoning between assistant chunks", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-reasoning-interleave-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ReasoningInterleavedHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "before reasoning " },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "reasoning", text: "internal step" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "after reasoning" },
      };
    }
  }

  class ReasoningInterleavedHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ReasoningInterleavedHistorySession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      throw new Error("Not used in this test");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ReasoningInterleavedHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000122",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  expect(manager.getTimeline(snapshot.id)).toEqual([
    {
      type: "assistant_message",
      text: "before reasoning ",
    },
    { type: "reasoning", text: "internal step" },
    { type: "assistant_message", text: "after reasoning" },
  ]);
});

test("createAgent fails when generated agent ID is not a UUID", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "not-a-uuid",
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("createAgent: agentId must be a UUID");
});

test("createAgent fails when explicit agent ID is not a UUID", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      "not-a-uuid",
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("createAgent: agentId must be a UUID");
});

test("createAgent persists provided title before returning", async () => {
  const agentId = "00000000-0000-4000-8000-000000000102";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Fix Login Bug",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.id).toBe(agentId);
  expect(snapshot.lifecycle).toBe("idle");

  const persisted = await storage.get(agentId);
  expect(persisted?.title).toBe("Fix Login Bug");
  expect(persisted?.id).toBe(agentId);
});

test("createAgent populates runtimeInfo after session creation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.2-codex",
      modeId: "full-access",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.runtimeInfo).toBeDefined();
  expect(snapshot.runtimeInfo?.model).toBe("gpt-5.2-codex");
  expect(snapshot.runtimeInfo?.sessionId).toBe(snapshot.persistence?.sessionId);
});

test("runAgent refreshes runtimeInfo after completion", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.runtimeInfo?.model).toBe("gpt-5.4");

  await manager.runAgent(snapshot.id, "hello");

  const refreshed = manager.getAgent(snapshot.id);
  expect(refreshed?.runtimeInfo?.model).toBe("gpt-5.2-codex");
});

test("waitForAgentEvent does not resolve idle until foreground turn is finalized", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-wait-coherence-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const releaseTurnCompleted = deferred<void>();

  class SlowTerminalSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await releaseTurnCompleted.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }
  }

  class SlowTerminalClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new SlowTerminalSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new SlowTerminalClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000124",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  const consumePromise = (async () => {
    for await (const _event of stream) {
      // Drain events so manager lifecycle progresses naturally.
    }
  })();

  // Wait for the turn to start
  await new Promise<void>((resolve) => setTimeout(resolve, 20));

  const waitPromise = manager.waitForAgentEvent(snapshot.id);

  // Should still be pending because turn_completed hasn't arrived
  const earlyResolution = await Promise.race([
    waitPromise.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(earlyResolution).toBe("pending");

  // Release the turn_completed event
  releaseTurnCompleted.resolve();
  const waited = await waitPromise;
  expect(waited.status).toBe("idle");

  await consumePromise;
});

test("waitForAgentRunStart resolves while a foreground run is still only pending", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-fast-start-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000124",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const run = manager.streamAgent(snapshot.id, "fast");
  const drainRun = (async () => {
    for await (const _event of run) {
      // Drain the fast foreground turn.
    }
  })();

  await expect(manager.waitForAgentRunStart(snapshot.id)).resolves.toBeUndefined();

  await drainRun;
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
});

test("waitForAgentRunStart ignores a prior turn error while the next run starts", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-error-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const retryStartEntered = deferred<void>();
  const releaseRetryStart = deferred<void>();

  class ErrorThenResumeSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.turnIdCounter}`;
      if (this.turnIdCounter === 1) {
        void (async () => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
          this.pushEvent({
            type: "turn_failed",
            provider: this.provider,
            turnId,
            error: "model at capacity",
          });
        })();
        return { turnId };
      }

      retryStartEntered.resolve();
      await releaseRetryStart.promise;
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }
  }

  class ErrorThenResumeClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ErrorThenResumeSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ErrorThenResumeClient() },
    registry: storage,
    logger,
  });
  let agentId: string | null = null;

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = snapshot.id;

    await manager.runAgent(agentId, "fail").catch(() => undefined);
    expect(manager.getAgent(agentId)?.lifecycle).toBe("error");

    const dispatch = await startAgentRun(manager, agentId, "resume", logger);
    expect(dispatch.disposition).toBe("turn_started");
    const wait = manager.waitForAgentRunStart(agentId);
    let earlyResult: "pending" | "resolved" | "rejected" = "pending";
    void wait.then(
      () => {
        earlyResult = "resolved";
        return earlyResult;
      },
      () => {
        earlyResult = "rejected";
        return earlyResult;
      },
    );
    await retryStartEntered.promise;
    await Promise.resolve();

    expect(earlyResult).toBe("pending");
    releaseRetryStart.resolve();
    await expect(wait).resolves.toBeUndefined();
    await manager.waitForAgentEvent(agentId);
  } finally {
    releaseRetryStart.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("replaceAgentRun does not emit idle or resolve waiters between interrupted and replacement runs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-replace-run-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowFirstRunToEnd = deferred<void>();
  const allowSecondRunToEnd = deferred<void>();

  class ReplaceRunSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      const turnNum = this.turnIdCounter;

      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        if (turnNum === 1) {
          await allowFirstRunToEnd.promise;
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            reason: "interrupted",
            turnId,
          });
        } else {
          await allowSecondRunToEnd.promise;
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      })();
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interrupted = true;
      allowFirstRunToEnd.resolve();
    }
  }

  class ReplaceRunClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ReplaceRunSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ReplaceRunClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000125",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycleUpdates: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || event.agent.id !== snapshot.id) {
        return;
      }
      lifecycleUpdates.push(event.agent.lifecycle);
    },
    { agentId: snapshot.id, replayState: false },
  );

  const firstRun = manager.streamAgent(snapshot.id, "first run");
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Drain events so lifecycle updates are applied.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const waitPromise = manager.waitForAgentEvent(snapshot.id);
  const secondRun = await manager.replaceAgentRun(snapshot.id, "second run");
  const secondRunDrain = (async () => {
    for await (const _event of secondRun) {
      // Drain replacement run.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const prematureResolution = await Promise.race([
    waitPromise.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(prematureResolution).toBe("pending");

  const runningIndexes = lifecycleUpdates.reduce<number[]>((indexes, status, index) => {
    if (status === "running") {
      indexes.push(index);
    }
    return indexes;
  }, []);
  expect(runningIndexes.length).toBeGreaterThanOrEqual(2);

  const firstReplacementRunningIndex = runningIndexes[1];
  expect(lifecycleUpdates.slice(0, firstReplacementRunningIndex).includes("idle")).toBe(false);

  allowSecondRunToEnd.resolve();

  const waited = await waitPromise;
  expect(waited.status).toBe("idle");

  await firstRunDrain;
  await secondRunDrain;
  unsubscribe();
});

test("onStop hears a stop before the agent settles and ignores a replacing prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-on-stop-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));

  class HeldTurnSession extends TestAgentSession {
    private turns = 0;
    private activeTurnId: string | null = null;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `held-turn-${++this.turns}`;
      this.activeTurnId = turnId;
      setTimeout(() => {
        if (this.activeTurnId === turnId)
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      const turnId = this.activeTurnId;
      if (!turnId) return;
      this.activeTurnId = null;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        reason: "interrupted",
        turnId,
      });
    }
  }

  class HeldTurnClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HeldTurnSession(config);
    }
  }

  const manager = new AgentManager({ clients: { codex: new HeldTurnClient() }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const stops: Array<{ agentId: string; lifecycle: string | undefined }> = [];
  const unsubscribe = manager.onStop((agentId) => {
    stops.push({ agentId, lifecycle: manager.getAgent(agentId)?.lifecycle });
  });
  const drain = async (run: AsyncGenerator<AgentStreamEvent>) => {
    for await (const _event of run) {
      // Drain events so lifecycle updates are applied.
    }
  };

  const first = drain(manager.streamAgent(agent.id, "first run"));
  await manager.waitForAgentRunStart(agent.id);
  const second = drain(await manager.replaceAgentRun(agent.id, "second run"));
  await manager.waitForAgentRunStart(agent.id);
  expect(stops).toEqual([]);

  await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
  expect(stops).toEqual([{ agentId: agent.id, lifecycle: "running" }]);
  expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

  // Nothing is running, so there is no turn to stop.
  await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "not_running" });
  expect(stops).toHaveLength(1);

  unsubscribe();
  await Promise.all([first, second]);
});

test("replaceAgentRun stays running when a stale old terminal arrives before the replacement turn is current", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-replace-stale-terminal-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const secondStartEntered = deferred<void>();
  const interruptStarted = deferred<void>();
  const allowInterruptToFinish = deferred<void>();
  const allowSecondStartToResolve = deferred<void>();
  const allowSecondTurnToComplete = deferred<void>();
  let capturedSession: StaleReplacementSession | null = null;

  class StaleReplacementSession extends TestAgentSession {
    private localTurnCounter = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.localTurnCounter}`;
      const turnNum = this.localTurnCounter;

      if (turnNum === 1) {
        setTimeout(() => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        }, 0);
        return { turnId };
      }

      secondStartEntered.resolve();
      await allowSecondStartToResolve.promise;
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await allowSecondTurnToComplete.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      interruptStarted.resolve();
      await allowInterruptToFinish.promise;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        reason: "Interrupted",
        turnId: "turn-1",
      });
    }
  }

  class StaleReplacementClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new StaleReplacementSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new StaleReplacementClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stateUpdates: Array<{ lifecycle: string; updatedAt: number }> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || event.agent.id !== snapshot.id) {
        return;
      }
      stateUpdates.push({
        lifecycle: event.agent.lifecycle,
        updatedAt: event.agent.updatedAt.getTime(),
      });
    },
    { agentId: snapshot.id, replayState: false },
  );

  const firstRun = manager.streamAgent(snapshot.id, "first run", {
    clientMessageId: "first-client-message",
  });
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Drain events so lifecycle updates are applied.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const replaceUpdatesStart = stateUpdates.length;
  const beforeReplaceUpdatedAt = manager.getAgent(snapshot.id)?.updatedAt.getTime() ?? 0;
  const secondRunPromise = manager.replaceAgentRun(snapshot.id, "replacement run", {
    clientMessageId: "replacement-client-message",
  });

  await interruptStarted.promise;
  const replacementUpdates = stateUpdates.slice(replaceUpdatesStart);
  expect(
    replacementUpdates.some(
      (update) => update.lifecycle === "running" && update.updatedAt > beforeReplaceUpdatedAt,
    ),
  ).toBe(true);
  expect(replacementUpdates.map((update) => update.lifecycle)).not.toContain("idle");
  allowInterruptToFinish.resolve();

  const secondRun = await secondRunPromise;
  const secondRunDrain = (async () => {
    for await (const _event of secondRun) {
      // Drain replacement run.
    }
  })();
  await secondStartEntered.promise;

  const replaceGapSnapshot = manager.getAgent(snapshot.id) as
    | { pendingReplacement: boolean; activeForegroundTurnId: string | null; lifecycle: string }
    | undefined;
  expect(replaceGapSnapshot?.pendingReplacement).toBe(true);
  expect(replaceGapSnapshot?.activeForegroundTurnId).toBeNull();
  expect(replaceGapSnapshot?.lifecycle).toBe("running");

  const replacementStart = manager.waitForAgentRunStart(snapshot.id);
  const prematureStart = await Promise.race([
    replacementStart.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(prematureStart).toBe("pending");

  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("running");
  expect(stateUpdates.at(-1)?.lifecycle).toBe("running");
  expect(stateUpdates.slice(replaceUpdatesStart).map((update) => update.lifecycle)).not.toContain(
    "idle",
  );

  allowSecondStartToResolve.resolve();

  await replacementStart;
  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(
    manager
      .fetchTimeline(snapshot.id, { direction: "tail", limit: 0 })
      .rows.find(
        (row) =>
          row.item.type === "user_message" &&
          row.item.clientMessageId === "replacement-client-message",
      )?.item,
  ).toMatchObject({ messageId: "replacement-client-message" });
  allowSecondTurnToComplete.resolve();
  await firstRunDrain;
  await secondRunDrain;
  unsubscribe();
});

test("applies live autonomous events and preserves usage omitted from completion", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-events-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new LiveEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000125",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycleUpdates: string[] = [];
  let sawRunningState = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === snapshot.id) {
        lifecycleUpdates.push(event.agent.lifecycle);
        if (event.agent.lifecycle === "running") {
          sawRunningState = true;
        }
        if (sawRunningState && event.agent.lifecycle === "idle") {
          resolveSettled();
        }
      }
    },
    { agentId: snapshot.id, replayState: false },
  );

  // Push autonomous events through the session's subscribe() callbacks
  const autonomousTurnId = "autonomous-turn-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn : null).toEqual({
      turnId: autonomousTurnId,
      startedAt: expect.any(String),
    });
  });
  capturedSession!.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: {
      inputTokens: 10,
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 175,
    },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "AUTONOMOUS_PUMP_MESSAGE" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await settled;

  const updated = manager.getAgent(snapshot.id);
  expect(updated?.lifecycle).toBe("idle");
  expect(updated ? toAgentPayload(updated).activeTurn : null).toBeNull();
  expect(updated?.lastUsage).toEqual({
    inputTokens: 10,
    contextWindowMaxTokens: 200_000,
    contextWindowUsedTokens: 175,
  });
  const usage = updated?.lastUsage;
  const completedAt = updated?.lastTurnCompletedAt;
  expect(completedAt).toEqual(expect.any(String));
  expect(manager.getTimeline(snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "AUTONOMOUS_PUMP_MESSAGE",
  });
  expect(lifecycleUpdates).toContain("running");
  expect(lifecycleUpdates).toContain("idle");
  capturedSession!.pushEvent({ type: "turn_failed", provider: "codex", error: "failed" });
  await vi.waitFor(() => {
    expect(manager.getAgent(snapshot.id)?.consecutiveErrors).toBe(1);
  });

  await manager.closeAgent(snapshot.id);
  await storage.flush();
  const reloadedStorage = new AgentStorage(storagePath, logger);
  const record = await reloadedStorage.get(snapshot.id);
  expect(record).toMatchObject({
    lastUsage: usage,
    lastTurnCompletedAt: completedAt,
    consecutiveErrors: 1,
  });
  if (!record) throw new Error("Expected a stored agent after close");
  expect(buildStoredAgentPayload(record, new Set(["codex"]), () => ({})).lastUsage).toEqual(usage);
  const reloaded = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: reloadedStorage,
    logger,
  });
  onTestFinished(async () => {
    await reloaded.closeAgent(snapshot.id);
    rmSync(workdir, { recursive: true, force: true });
  });
  const resumed = await ensureAgentLoaded(snapshot.id, {
    agentManager: reloaded,
    agentStorage: reloadedStorage,
    logger,
  });
  expect(resumed).toMatchObject({
    lastUsage: usage,
    lastTurnCompletedAt: completedAt,
    consecutiveErrors: 1,
  });
  await reloaded.runAgent(snapshot.id, "Recover");
  expect(reloaded.getAgent(snapshot.id)?.consecutiveErrors).toBe(0);
  await reloaded.resetAgentSession(snapshot.id);
  expect(reloaded.getAgent(snapshot.id)).toMatchObject({
    lastUsage: undefined,
    lastTurnCompletedAt: undefined,
    resetEpoch: 1,
    consecutiveErrors: 0,
  });
  await reloaded.closeAgent(snapshot.id);
  await reloaded.resetAgentSession(snapshot.id);
  const resetRecord = await new AgentStorage(storagePath, logger).get(snapshot.id);
  expect(resetRecord).toMatchObject({ resetEpoch: 2, consecutiveErrors: 0 });
  expect(resetRecord?.lastUsage).toBeUndefined();
  expect(resetRecord?.lastTurnCompletedAt).toBeUndefined();
});

test("ignores stale autonomous terminals without lowering the active turn lifecycle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-autonomous-terminal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LiveEventClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: "prior-untracked-turn",
    usage: { inputTokens: 7 },
  });
  capturedSession!.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "prior-untracked-turn",
    error: "turn-b marker",
  });
  await vi.waitFor(() => {
    const priorFailure = manager.getAgent(snapshot.id);
    expect(priorFailure?.lastError).toBe("turn-b marker");
    expect(priorFailure?.lastUsage).toEqual({ inputTokens: 7 });
  });

  capturedSession!.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-b" });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn?.turnId : null).toBe("turn-b");
    expect(running?.lastError).toBeUndefined();
  });

  const active = manager.getAgent(snapshot.id)!;
  active.pendingPermissions.set("turn-b-permission", {
    id: "turn-b-permission",
    provider: "codex",
    name: "Current turn permission",
    kind: "tool",
  });
  const timelineBeforeStaleTerminals = manager.getTimeline(snapshot.id);

  const staleTerminals: AgentStreamEvent[] = [
    {
      type: "turn_completed",
      provider: "codex",
      turnId: "turn-a",
      usage: { inputTokens: 99 },
    },
    { type: "turn_failed", provider: "codex", turnId: "turn-a", error: "late failure" },
    { type: "turn_canceled", provider: "codex", turnId: "turn-a", reason: "late cancel" },
  ];
  for (const terminal of staleTerminals) {
    const processed = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribe(
        (event) => {
          if (
            event.type === "agent_stream" &&
            event.agentId === snapshot.id &&
            event.event.type === terminal.type
          ) {
            unsubscribe();
            resolve();
          }
        },
        { agentId: snapshot.id, replayState: false },
      );
    });
    capturedSession!.pushEvent(terminal);
    await processed;
    const stillRunning = manager.getAgent(snapshot.id);
    expect(stillRunning?.lifecycle).toBe("running");
    expect(stillRunning ? toAgentPayload(stillRunning).activeTurn?.turnId : null).toBe("turn-b");
    expect(stillRunning?.lastError).toBeUndefined();
    expect(stillRunning?.lastUsage).toEqual({ inputTokens: 7 });
    expect(stillRunning?.pendingPermissions.has("turn-b-permission")).toBe(true);
    expect(manager.getTimeline(snapshot.id)).toEqual(timelineBeforeStaleTerminals);
  }

  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-b" });
  await vi.waitFor(() => {
    const settled = manager.getAgent(snapshot.id);
    expect(settled?.lifecycle).toBe("idle");
    expect(settled ? toAgentPayload(settled).activeTurn : null).toBeNull();
  });
});

test("preserves terminal fallback when no active turn identity was observed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-untracked-terminal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LiveEventClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  capturedSession!.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "untracked-turn",
    error: "untracked failure",
  });

  await vi.waitFor(() => {
    const failed = manager.getAgent(snapshot.id);
    expect(failed?.lifecycle).toBe("error");
    expect(failed?.lastError).toBe("untracked failure");
  });
  expect(manager.getTimeline(snapshot.id)).toContainEqual(
    expect.objectContaining({
      type: "assistant_message",
      text: expect.stringContaining("untracked failure"),
    }),
  );
});

test("cancelAgentRun waits for an acknowledged autonomous interrupt to settle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-cancel-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class LiveInterruptSession extends TestAgentSession {
    public interruptCount = 0;
    readonly interruptCalled = deferred<void>();

    override async interrupt(): Promise<void> {
      this.interruptCount += 1;
      this.interruptCalled.resolve(undefined);
    }
  }

  class LiveInterruptClient extends TestAgentClient {
    lastSession: LiveInterruptSession | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new LiveInterruptSession(config);
      this.lastSession = session;
      return session;
    }
  }

  const client = new LiveInterruptClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000129",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const capturedSession = client.lastSession!;

  await new Promise<void>((resolve) => {
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type !== "agent_state") {
          return;
        }
        if (event.agent.id !== snapshot.id) {
          return;
        }
        if (event.agent.lifecycle !== "running") {
          return;
        }
        unsubscribe();
        resolve();
      },
      { agentId: snapshot.id, replayState: false },
    );
    capturedSession.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "autonomous-cancel-1",
    });
  });

  const beforeCancel = manager.getAgent(snapshot.id);
  expect(beforeCancel?.lifecycle).toBe("running");
  expect(beforeCancel?.activeForegroundTurnId).toBeNull();

  let cancelSettled = false;
  const cancelPromise = manager.cancelAgentRun(snapshot.id).finally(() => {
    cancelSettled = true;
  });
  await capturedSession.interruptCalled.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(cancelSettled).toBe(false);
  expect(client.lastSession?.interruptCount).toBe(1);

  capturedSession.pushEvent({
    type: "turn_canceled",
    provider: "codex",
    turnId: "autonomous-cancel-1",
    reason: "interrupted",
  });

  await expect(cancelPromise).resolves.toEqual({ status: "settled" });
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
});

test("failed replacement cancellation preserves an autonomous running state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-replace-rejected-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class RejectingLiveInterruptSession extends TestAgentSession {
    override async interrupt(): Promise<void> {
      throw new Error("provider still owns the autonomous turn");
    }
  }

  class RejectingLiveInterruptClient extends TestAgentClient {
    readonly session = new RejectingLiveInterruptSession({
      provider: "codex",
      cwd: workdir,
    });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }

  const client = new RejectingLiveInterruptClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
    idFactory: () => "00000000-0000-4000-8000-000000000130",
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const running = waitForAgentLifecycle(manager, agent.id, "running");

    client.session.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "autonomous-replace-1",
    });
    await running;

    await expect(manager.replaceAgentRun(agent.id, "replacement prompt")).rejects.toThrow(
      `Cannot replace agent ${agent.id} because its active run cancellation was not acknowledged`,
    );
    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "running",
      activeForegroundTurnId: null,
    });
  } finally {
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("waitForAgentEvent waitForActive resolves for autonomous live-event run", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-wait-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new LiveEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const autonomousTurnId = "autonomous-wait-1";
  const waitPromise = manager.waitForAgentEvent(snapshot.id, { waitForActive: true });
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  const result = await waitPromise;
  expect(result.status).toBe("idle");
});

test("autonomous events arriving during foreground run are processed via subscribe", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-during-fg-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const releaseForeground = deferred<void>();

  let capturedSession: TestAgentSession | null = null;

  class ForegroundSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "fg-turn-1";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await releaseForeground.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }

  class ForegroundClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new ForegroundSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ForegroundClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000127",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const foreground = manager.streamAgent(snapshot.id, "foreground run");
  const foregroundResults = (async () => {
    const events: AgentStreamEvent[] = [];
    for await (const event of foreground) {
      events.push(event);
    }
    return events;
  })();

  // Wait for the foreground turn to start (lifecycle -> running)
  await new Promise<void>((resolve) => {
    const unsub = manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === snapshot.id &&
          event.agent.lifecycle === "running"
        ) {
          unsub();
          resolve();
        }
      },
      { agentId: snapshot.id, replayState: true },
    );
  });

  // Push autonomous events while foreground is active
  const autonomousTurnId = "autonomous-during-fg-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn?.turnId : null).toBe("fg-turn-1");
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "AUTONOMOUS_DURING_FOREGROUND" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  await vi.waitFor(() =>
    expect(manager.getTimeline(snapshot.id)).toContainEqual({
      type: "assistant_message",
      text: "AUTONOMOUS_DURING_FOREGROUND",
    }),
  );
  const stillForeground = manager.getAgent(snapshot.id);
  expect(stillForeground?.lifecycle).toBe("running");
  expect(stillForeground ? toAgentPayload(stillForeground).activeTurn?.turnId : null).toBe(
    "fg-turn-1",
  );

  releaseForeground.resolve();
  const foregroundEvents = await foregroundResults;

  // Foreground stream should contain its own turn events but NOT autonomous events
  expect(foregroundEvents.some((event) => event.type === "turn_completed")).toBe(true);
  expect(
    foregroundEvents.some(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "assistant_message" &&
        event.item.text.includes("AUTONOMOUS_DURING_FOREGROUND"),
    ),
  ).toBe(false);

  // Autonomous timeline item should still be recorded in the agent timeline
  expect(manager.getTimeline(snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "AUTONOMOUS_DURING_FOREGROUND",
  });
});

test("subscribe error isolation: throwing subscriber does not break event flow", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-subscribe-isolation-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  let capturedSession: TestAgentSession | null = null;

  class IsolationClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new IsolationClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000128",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const receivedEvents: string[] = [];
  const settled = new Promise<void>((resolve) => {
    manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === snapshot.id &&
          event.agent.lifecycle === "idle"
        ) {
          resolve();
        }
        if (event.type === "agent_stream" && event.agentId === snapshot.id) {
          receivedEvents.push(event.event.type);
        }
      },
      { agentId: snapshot.id, replayState: false },
    );
  });

  const autonomousTurnId = "autonomous-isolation-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "EVENT_AFTER_ERROR" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  await settled;

  expect(receivedEvents).toContain("turn_started");
  expect(receivedEvents).toContain("timeline");
  expect(receivedEvents).toContain("turn_completed");
  expect(manager.getTimeline(snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "EVENT_AFTER_ERROR",
  });
});

test("keeps updatedAt monotonic when user message and run start happen in the same millisecond", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_000);
  try {
    await manager.appendTimelineItem(snapshot.id, { type: "user_message", text: "hello" });
    const afterMessage = manager.getAgent(snapshot.id);
    expect(afterMessage).toBeDefined();
    const messageUpdatedAt = afterMessage!.updatedAt.getTime();

    const stream = manager.streamAgent(snapshot.id, "hello");
    // Advance the generator so startTurn runs and lifecycle transitions to running
    await stream.next();
    const afterRunStart = manager.getAgent(snapshot.id);
    expect(afterRunStart).toBeDefined();
    expect(afterRunStart!.updatedAt.getTime()).toBeGreaterThan(messageUpdatedAt);

    // Drain the rest of the stream
    while (true) {
      const next = await stream.next();
      if (next.done) break;
    }
  } finally {
    nowSpy.mockRestore();
  }
});

test("runAgent assembles finalText from trailing assistant chunks", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const expectedFinalText =
    '```json\n{"message":"Reserve space for archive button in sidebar agent list"}\n```';

  class ChunkedAssistantSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private subs = new Set<(event: AgentStreamEvent) => void>();
    private turnCounter = 0;

    async run(): Promise<AgentRunResult> {
      return {
        sessionId: this.id,
        finalText: "",
        timeline: [],
      };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `chunked-turn-${++this.turnCounter}`;
      setTimeout(() => {
        for (const cb of this.subs) {
          cb({ type: "turn_started", provider: this.provider, turnId });
          cb({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "assistant_message",
              text: '```json\n{"message":"Reserve space for archive button in side',
            },
            turnId,
          });
          cb({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "assistant_message",
              text: 'bar agent list"}\n```',
            },
            turnId,
          });
          cb({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subs.add(callback);
      return () => {
        this.subs.delete(callback);
      };
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: null,
        modeId: null,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return null;
    }

    async setMode(): Promise<void> {}

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      return {
        provider: this.provider,
        sessionId: this.id,
      };
    }

    async interrupt(): Promise<void> {}

    async close(): Promise<void> {}
  }

  class ChunkedAssistantClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new ChunkedAssistantSession();
    }

    async resumeSession(): Promise<AgentSession> {
      return new ChunkedAssistantSession();
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ChunkedAssistantClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const result = await manager.runAgent(snapshot.id, "generate commit message");
  expect(result.finalText).toBe(expectedFinalText);
});

test("listAgents excludes internal agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const generatedAgentIds = [
    "00000000-0000-4000-8000-000000000105",
    "00000000-0000-4000-8000-000000000106",
  ];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => generatedAgentIds[agentCounter++] ?? randomUUID(),
  });

  // Create a normal agent
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Normal Agent",
    },
    undefined,
    { workspaceId: undefined },
  );

  // Create an internal agent
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const agents = manager.listAgents();
  expect(agents).toHaveLength(1);
  expect(agents[0]?.config.title).toBe("Normal Agent");

  // Opting in lists both, and the internal one is marked.
  const everyAgent = manager.listAgents({ includeInternal: true });
  expect(everyAgent.map((agent) => [agent.config.title, agent.internal])).toEqual([
    ["Normal Agent", false],
    ["Internal Agent", true],
  ]);
});

test("workspace ownership does not turn an ordinary agent into a disposable helper", async () => {
  const agentId = "00000000-0000-4000-8000-000000000115";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const beforeHookCalls: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => agentId,
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) => {
        beforeHookCalls.push(name);
        return request;
      },
    },
  });

  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Helper" }, undefined, {
    workspaceId: "wks_internal",
  });

  expect(manager.getAgent(agentId)?.internal).toBe(false);
  expect(manager.listAgents().map((agent) => agent.id)).toEqual([agentId]);
  expect(await storage.get(agentId)).not.toBeNull();
  // Workspace ownership preserves ordinary agent lifecycle hooks.
  expect(beforeHookCalls).toContain("agent.create.before");
});

test("global subscribers receive internal agent events only when they opt in", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000116";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Agent", internal: true },
    undefined,
    { workspaceId: undefined },
  );

  const hidden: string[] = [];
  const optedIn: string[] = [];
  const unsubscribeHidden = manager.subscribe((event) => {
    if (event.type === "agent_state") hidden.push(event.agent.id);
  });
  const unsubscribeOptedIn = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") optedIn.push(event.agent.id);
    },
    { includeInternal: true },
  );

  expect(hidden).toEqual([]);
  expect(optedIn).toEqual([internalAgentId]);

  await manager.archiveAgent(internalAgentId);
  expect(hidden).toEqual([]);
  expect(optedIn.length).toBeGreaterThan(1);
  unsubscribeHidden();
  unsubscribeOptedIn();
});

test("agent removal notifications respect scoped subscriptions and internal visibility", () => {
  const manager = new AgentManager({ clients: {}, logger });
  const removedId = "00000000-0000-4000-8000-000000000901";
  const internalId = "00000000-0000-4000-8000-000000000902";
  const otherId = "00000000-0000-4000-8000-000000000903";
  const publicEvents: AgentManagerEvent[] = [];
  const allEvents: AgentManagerEvent[] = [];
  const scopedEvents: AgentManagerEvent[] = [];
  const internalEvents: AgentManagerEvent[] = [];
  const unrelatedEvents: AgentManagerEvent[] = [];
  const releases = [
    manager.subscribe((event) => publicEvents.push(event), { replayState: false }),
    manager.subscribe((event) => allEvents.push(event), {
      replayState: false,
      includeInternal: true,
    }),
    manager.subscribe((event) => scopedEvents.push(event), {
      replayState: false,
      agentId: removedId,
    }),
    manager.subscribe((event) => internalEvents.push(event), {
      replayState: false,
      agentId: internalId,
    }),
    manager.subscribe((event) => unrelatedEvents.push(event), {
      replayState: false,
      agentId: otherId,
    }),
  ];
  try {
    manager.notifyAgentRemoved({ id: removedId, workspaceId: "workspace" });
    manager.notifyAgentRemoved({ id: internalId, workspaceId: "workspace", internal: true });
    const publicRemoval = {
      type: "agent_removed",
      agentId: removedId,
      workspaceId: "workspace",
      internal: false,
    };
    const internalRemoval = {
      type: "agent_removed",
      agentId: internalId,
      workspaceId: "workspace",
      internal: true,
    };
    expect(publicEvents).toEqual([publicRemoval]);
    expect(allEvents).toEqual([publicRemoval, internalRemoval]);
    expect(scopedEvents).toEqual([publicRemoval]);
    expect(internalEvents).toEqual([internalRemoval]);
    expect(unrelatedEvents).toEqual([]);
  } finally {
    for (const release of releases) release();
  }
});

test("getAgent returns internal agents by ID", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000107";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const agent = manager.getAgent(internalAgentId);
  expect(agent).not.toBeNull();
  expect(agent?.internal).toBe(true);
});

test("archiveAgent closes an internal agent without writing a record", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000108";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const { archivedAt } = await manager.archiveAgent(internalAgentId);

  expect(Number.isNaN(Date.parse(archivedAt))).toBe(false);
  expect(manager.getAgent(internalAgentId)).toBeNull();
  expect(await storage.get(internalAgentId)).toBeNull();
  expect(await storage.listAll()).toEqual([]);
  expect(manager.getRetiredInternalAgent(internalAgentId)).toEqual({
    record: expect.objectContaining({
      id: internalAgentId,
      title: "Internal Agent",
      internal: true,
      archivedAt,
      lastStatus: "idle",
    }),
    lastMessage: null,
  });
  expect(manager.getRetiredInternalAgent("00000000-0000-4000-8000-000000000999")).toBeNull();
});

test("archiveAgent on an internal parent still archives its attached children", async () => {
  const parentAgentId = "00000000-0000-4000-8000-000000000109";
  const childAgentId = "00000000-0000-4000-8000-000000000110";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const ids = [parentAgentId, childAgentId];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => ids[agentCounter++] ?? randomUUID(),
  });

  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Parent", internal: true },
    undefined,
    { workspaceId: "workspace" },
  );
  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Child" }, undefined, {
    workspaceId: undefined,
    labels: { "paseo.parent-agent-id": parentAgentId },
  });

  await manager.archiveAgent(parentAgentId);

  expect(manager.getAgent(parentAgentId)).toBeNull();
  expect(manager.getAgent(childAgentId)).toBeNull();
  const child = await storage.get(childAgentId);
  expect(child?.archivedAt).toEqual(expect.any(String));
  expect(await storage.get(parentAgentId)).toBeNull();
});

test("archiveAgent on a parent archives its live internal children", async () => {
  const parentAgentId = "00000000-0000-4000-8000-000000000111";
  const childAgentId = "00000000-0000-4000-8000-000000000112";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const ids = [parentAgentId, childAgentId];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => ids[agentCounter++] ?? randomUUID(),
  });

  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Parent" }, undefined, {
    workspaceId: "workspace",
  });
  // An internal child is never in storage, so only the live scan can reach it.
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Child", internal: true },
    undefined,
    { workspaceId: undefined, labels: { "paseo.parent-agent-id": parentAgentId } },
  );
  expect(manager.getAgent(childAgentId)).not.toBeNull();

  await manager.archiveAgent(parentAgentId);

  expect(manager.getAgent(parentAgentId)).toBeNull();
  expect(manager.getAgent(childAgentId)).toBeNull();
  expect(manager.getRetiredInternalAgent(childAgentId)?.record.archivedAt).toEqual(
    expect.any(String),
  );
  expect(await storage.get(childAgentId)).toBeNull();
});

test("subscribe does not emit state events for internal agents to global subscribers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const generatedAgentIds = [
    "00000000-0000-4000-8000-000000000108",
    "00000000-0000-4000-8000-000000000109",
  ];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => generatedAgentIds[agentCounter++] ?? randomUUID(),
  });

  const receivedEvents: string[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_state") {
      receivedEvents.push(event.agent.id);
    }
  });

  // Create a normal agent - should emit
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Normal Agent",
    },
    undefined,
    { workspaceId: undefined },
  );

  // Create an internal agent - should NOT emit to global subscriber
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Should only have events from the normal agent
  expect(receivedEvents.filter((id) => id === generatedAgentIds[0]).length).toBeGreaterThan(0);
  expect(receivedEvents.filter((id) => id === generatedAgentIds[1]).length).toBe(0);
});

test("subscribe hides provider subagents of internal parents from global subscribers", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000117";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-internal-provider-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessionHolder: { current: TestAgentSession | null } = { current: null };
  class InternalProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      sessionHolder.current = new TestAgentSession(config);
      return sessionHolder.current;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new InternalProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });
  const globalEvents: AgentManagerEvent[] = [];
  const scopedEvents: AgentManagerEvent[] = [];
  manager.subscribe((event) => globalEvents.push(event), { replayState: false });
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Agent", internal: true },
    undefined,
    { workspaceId: undefined },
  );
  manager.subscribe((event) => scopedEvents.push(event), {
    agentId: internalAgentId,
    replayState: false,
  });

  sessionHolder.current?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "hidden-child", title: "Hidden child", status: "running" },
  });
  await manager.flush();

  expect(globalEvents.filter((event) => event.type === "provider_subagent")).toEqual([]);
  expect(scopedEvents).toContainEqual(
    expect.objectContaining({
      type: "provider_subagent",
      event: expect.objectContaining({
        type: "upsert",
        subagent: expect.objectContaining({
          id: "hidden-child",
          parentAgentId: internalAgentId,
        }),
      }),
    }),
  );
  expect(() => manager.listProviderSubagents(internalAgentId)).toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  expect(() => manager.getProviderSubagent(internalAgentId, "hidden-child")).toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  expect(() => manager.fetchProviderSubagentTimeline(internalAgentId, "hidden-child")).toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  expect(manager.listProviderSubagentActivity()).toEqual([]);
});

test("subscribe emits state events for internal agents when subscribed by agentId", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000110";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  const receivedEvents: string[] = [];
  // Subscribe specifically to the internal agent
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state") {
        receivedEvents.push(event.agent.id);
      }
    },
    { agentId: internalAgentId, replayState: false },
  );

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Should receive events when subscribed by specific agentId
  expect(receivedEvents.filter((id) => id === internalAgentId).length).toBeGreaterThan(0);
});

test("subscribe fails when filter agentId is not a UUID", () => {
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    logger,
  });

  expect(() =>
    manager.subscribe(() => {}, {
      agentId: "invalid-agent-id",
    }),
  ).toThrow("subscribe: agentId must be a UUID");
});

test("onAgentAttention is not called for internal agents", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000111";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const attentionCalls: string[] = [];
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
    onAgentAttention: ({ agentId }) => {
      attentionCalls.push(agentId);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Run and complete the agent (which normally triggers attention)
  await manager.runAgent(agent.id, "hello");

  // Should NOT have triggered attention callback for internal agent
  expect(attentionCalls).toHaveLength(0);
});

test("onAgentAttention is not called for delegated child agents", async () => {
  const parentAgentId = "00000000-0000-4000-8000-000000000111";
  const childAgentId = "00000000-0000-4000-8000-000000000112";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const attentionCalls: string[] = [];
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => childAgentId,
    onAgentAttention: ({ agentId }) => {
      attentionCalls.push(agentId);
    },
  });

  await manager.createAgent({ provider: "codex", cwd: workdir }, parentAgentId, {
    workspaceId: "workspace",
  });
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Delegated Child Agent",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parentAgentId }, workspaceId: undefined },
  );

  await manager.runAgent(agent.id, "hello");

  expect(attentionCalls).toEqual([]);
});

test("clearAgentAttention on errored agent stays cleared until a new error transition", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-error-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class FailingSession extends TestAgentSession {
    private attempt = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.attempt += 1;
      const attempt = this.attempt;
      const turnId = `fail-turn-${attempt}`;
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: `boom-${attempt}`,
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class FailingClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FailingSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new FailingSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: {
      codex: new FailingClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000130",
    onAgentAttention: ({ reason }) => {
      attentionReasons.push(reason);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Attention transition test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "fail once")).rejects.toThrow("boom-1");
  await manager.flush();

  const afterFirstFailure = manager.getAgent(agent.id);
  expect(afterFirstFailure?.lifecycle).toBe("error");
  expect(afterFirstFailure?.attention.requiresAttention).toBe(true);
  expect(afterFirstFailure?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });

  const persistedAfterFirstFailure = await storage.get(agent.id);
  expect(persistedAfterFirstFailure?.lastStatus).toBe("error");
  expect(persistedAfterFirstFailure?.requiresAttention).toBe(true);
  expect(persistedAfterFirstFailure?.attentionReason).toBe("error");

  await manager.clearAgentAttention(agent.id);
  manager.notifyAgentState(agent.id);
  await manager.flush();

  const afterClear = manager.getAgent(agent.id);
  expect(afterClear?.lifecycle).toBe("error");
  expect(afterClear?.attention).toEqual({ requiresAttention: false });

  const persistedAfterClear = await storage.get(agent.id);
  expect(persistedAfterClear?.lastStatus).toBe("error");
  expect(persistedAfterClear?.requiresAttention).toBe(false);
  expect(persistedAfterClear?.attentionReason).toBeNull();

  await expect(manager.runAgent(agent.id, "fail again")).rejects.toThrow("boom-2");
  await manager.flush();

  const afterSecondFailure = manager.getAgent(agent.id);
  expect(afterSecondFailure?.lifecycle).toBe("error");
  expect(afterSecondFailure?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
  expect(attentionReasons).toEqual(["error", "error"]);

  const persistedAfterSecondFailure = await storage.get(agent.id);
  expect(persistedAfterSecondFailure?.lastStatus).toBe("error");
  expect(persistedAfterSecondFailure?.requiresAttention).toBe(true);
  expect(persistedAfterSecondFailure?.attentionReason).toBe("error");
});

test.each([
  ["autonomous", "turn_completed", "idle", "finished", undefined],
  ["autonomous", "turn_failed", "error", "error", "Retry failed."],
  ["foreground", "turn_completed", "idle", "finished", undefined],
  ["foreground", "turn_failed", "error", "error", "Retry failed."],
] as const)(
  "%s recovery clears error attention before %s",
  async (mode, terminal, status, expectedReason, lastError) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-recovery-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    class RecoverySession extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        return { turnId: "recovered-turn" };
      }
    }

    class RecoveryClient extends TestAgentClient {
      readonly session = new RecoverySession({ provider: "codex", cwd: workdir });

      override async createSession(): Promise<AgentSession> {
        return this.session;
      }
    }

    const client = new RecoveryClient();
    const attentionReasons: Array<"finished" | "error" | "permission"> = [];
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      onAgentAttention: ({ reason }) => attentionReasons.push(reason),
    });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    const running = waitForAgentLifecycle(manager, agent.id, "running");
    client.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "failed-turn" });
    await running;
    const failed = waitForAgentLifecycle(manager, agent.id, "error");
    client.session.pushEvent({
      type: "turn_failed",
      provider: "codex",
      turnId: "failed-turn",
      error: "Selected model is at capacity.",
    });
    await failed;
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status: "error",
      attentionReason: "error",
      lastError: "Selected model is at capacity.",
    });

    const recovered = waitForAgentLifecycle(manager, agent.id, "running");
    const stream =
      mode === "foreground"
        ? drainAsyncGenerator(manager.streamAgent(agent.id, "Continue after capacity recovers."))
        : null;
    if (mode === "autonomous") {
      client.session.pushEvent({
        type: "turn_started",
        provider: "codex",
        turnId: "recovered-turn",
      });
    }
    await recovered;
    await manager.flush();
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status: "running",
      requiresAttention: false,
      attentionReason: null,
    });
    expect(manager.getAgent(agent.id)?.lastError).toBeUndefined();
    expect(await storage.get(agent.id)).toMatchObject({
      lastStatus: "running",
      requiresAttention: false,
      attentionReason: null,
    });
    expect((await storage.get(agent.id))?.lastError).toBeUndefined();

    const settled = waitForAgentLifecycle(manager, agent.id, status);
    client.session.pushEvent({
      type: terminal,
      provider: "codex",
      turnId: "recovered-turn",
      ...(terminal === "turn_failed" ? { error: "Retry failed." } : {}),
    });
    await settled;
    await stream;
    await manager.flush();
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status,
      requiresAttention: true,
      attentionReason: expectedReason,
    });
    expect(manager.getAgent(agent.id)?.lastError).toBe(lastError);
    expect(await storage.get(agent.id)).toMatchObject({
      lastStatus: status,
      requiresAttention: true,
      attentionReason: expectedReason,
    });
    expect((await storage.get(agent.id))?.lastError).toBe(lastError);
    expect(attentionReasons).toEqual(["error", expectedReason]);
  },
);

test("turns an agent starts on its own keep its finish unread until it is read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-autonomous-finish-unread-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class AutonomousClient extends TestAgentClient {
    readonly session = new TestAgentSession({ provider: "codex", cwd: workdir });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }

  const client = new AutonomousClient();
  const attention: Array<{ reason: string; attentionTimestamp: Date | null }> = [];
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    onAgentAttention: ({ reason, attentionTimestamp }) =>
      attention.push({ reason, attentionTimestamp }),
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  async function runAutonomousTurn(turnId: string): Promise<void> {
    const running = waitForAgentLifecycle(manager, agent.id, "running");
    client.session.pushEvent({ type: "turn_started", provider: "codex", turnId });
    await running;
    const idle = waitForAgentLifecycle(manager, agent.id, "idle");
    client.session.pushEvent({ type: "turn_completed", provider: "codex", turnId });
    await idle;
  }

  // A background task's output wakes the agent three times while nobody reads it.
  await runAutonomousTurn("wake-1");
  await runAutonomousTurn("wake-2");
  await runAutonomousTurn("wake-3");
  // Each finish is reported, and all three belong to the same unread finish.
  const unreadFinish = attention[0]?.attentionTimestamp;
  expect(unreadFinish).toBeInstanceOf(Date);
  expect(attention).toEqual([
    { reason: "finished", attentionTimestamp: unreadFinish },
    { reason: "finished", attentionTimestamp: unreadFinish },
    { reason: "finished", attentionTimestamp: unreadFinish },
  ]);
  expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
  });

  // After the user reads the agent, its next finish is a new unread finish.
  await manager.clearAgentAttention(agent.id);
  await runAutonomousTurn("wake-4");
  expect(attention).toHaveLength(4);
  expect(attention[3]?.reason).toBe("finished");
  expect(attention[3]?.attentionTimestamp).not.toBe(unreadFinish);
});

test("streamAgent clears pending run when startTurn fails before a turn id exists", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-start-turn-failure-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class FailsOnceBeforeTurnSession extends TestAgentSession {
    private attempt = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.attempt += 1;
      if (this.attempt === 1) {
        throw new Error("Invalid request: missing field `text`");
      }
      return super.startTurn();
    }
  }

  class FailsOnceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly session = new FailsOnceBeforeTurnSession({
      provider: "codex",
      cwd: workdir,
    });

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return this.session;
    }

    async resumeSession(): Promise<AgentSession> {
      return this.session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new FailsOnceClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Start turn failure cleanup",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(
    manager.runAgent(agent.id, "fail before turn id", {
      clientMessageId: "rejected-prompt",
    }),
  ).rejects.toThrow("Invalid request: missing field `text`");
  expect(manager.getTimeline(agent.id)).toEqual([
    {
      type: "user_message",
      text: "fail before turn id",
      clientMessageId: "rejected-prompt",
      messageId: "rejected-prompt",
    },
    { type: "assistant_message", text: "[System Error] Invalid request: missing field `text`" },
  ]);

  await expect(manager.runAgent(agent.id, "second turn")).resolves.toEqual(
    expect.objectContaining({
      sessionId: expect.any(String),
      canceled: false,
    }),
  );
});

test("canceling a pending Codex start settles as canceled without accepting its prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-codex-cold-cancel-"));
  const threadLoaded = deferred<{ data: string[] }>();
  const appServer = createFakeCodexAppServer({ "thread/loaded/list": () => threadLoaded.promise });
  class ColdStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new CodexAppServerAgentSession(config, null, logger, async () => appServer.child);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ColdStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });
  const events: AgentStreamEvent[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_stream") events.push(event.event);
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    // Drain the stream: a fresh Codex agent has no session handle for runAgent before its first turn.
    const senderStart = new ForegroundPromptStart(agent.id);
    const firstRun = drainAsyncGenerator(
      manager.streamAgent(
        agent.id,
        "Canceled prompt",
        { clientMessageId: "canceled-prompt" },
        senderStart,
      ),
    );
    void firstRun.catch(() => undefined);
    await appServer.waitForRequest("thread/loaded/list");
    const senderRejection = expect(senderStart.started).rejects.toThrow(
      "its prompt was not delivered",
    );
    const cancel = manager.cancelAgentRun(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    threadLoaded.resolve({ data: ["thread-1"] });
    await expect(cancel).resolves.toEqual({ status: "settled" });
    await expect(firstRun).resolves.toBeUndefined();
    await senderRejection;
    expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle", lastError: undefined });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(events.map((event) => event.type)).toEqual(["timeline", "turn_canceled"]);
    // The canceled attempt stays in history like a rejected one, without being delivered.
    expect(manager.getTimeline(agent.id)).toEqual([
      {
        type: "user_message",
        text: "Canceled prompt",
        clientMessageId: "canceled-prompt",
        messageId: "canceled-prompt",
      },
    ]);
    expect(appServer.requests().some((request) => request.method === "turn/start")).toBe(false);

    const nextRun = manager.runAgent(agent.id, "Next prompt", { clientMessageId: "next-prompt" });
    await appServer.waitForRequest("turn/start");
    appServer.startsTurn({ threadId: "thread-1", turnId: "next-turn" });
    appServer.completeTurn();
    await expect(nextRun).resolves.toMatchObject({ canceled: false });
    appServer.assertNoErrors();
  } finally {
    threadLoaded.resolve({ data: ["thread-1"] });
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("stopping a Codex replacement of a stalled start clears replacement activity", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-codex-replacement-cancel-"));
  const firstLoaded = deferred<{ data: string[] }>();
  const firstInterruptRequested = deferred<void>();
  const replacementLoaded = deferred<{ data: string[] }>();
  const replacementEntered = deferred<void>();
  let loadCount = 0;
  const appServer = createFakeCodexAppServer({
    "thread/loaded/list": () => {
      loadCount += 1;
      if (loadCount === 1) return firstLoaded.promise;
      replacementEntered.resolve();
      return replacementLoaded.promise;
    },
  });
  class ColdStartSession extends CodexAppServerAgentSession {
    override async interrupt(): Promise<void> {
      const interruption = super.interrupt();
      firstInterruptRequested.resolve();
      await interruption;
    }
  }
  class ColdStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ColdStartSession(config, null, logger, async () => appServer.child);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ColdStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstRun = drainAsyncGenerator(manager.streamAgent(agent.id, "Original prompt"));
    await appServer.waitForRequest("thread/loaded/list");
    const replacement = manager.replaceAgentRun(agent.id, "Replacement prompt");
    await firstInterruptRequested.promise;
    firstLoaded.resolve({ data: ["thread-1"] });
    const replacementStream = await replacement;
    await expect(firstRun).resolves.toBeUndefined();
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
    const replacementEvent = replacementStream.next();
    await replacementEntered.promise;
    const cancel = manager.cancelAgentRun(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    replacementLoaded.resolve({ data: ["thread-1"] });
    await expect(cancel).resolves.toEqual({ status: "settled" });
    await expect(replacementEvent).resolves.toMatchObject({
      value: { type: "turn_canceled" },
    });
    await expect(replacementStream.next()).resolves.toMatchObject({ done: true });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(appServer.requests().some((request) => request.method === "turn/start")).toBe(false);
    appServer.assertNoErrors();
  } finally {
    firstLoaded.resolve({ data: ["thread-1"] });
    replacementLoaded.resolve({ data: ["thread-1"] });
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stalled Codex start canceled by its replacement rejects its sender's start wait", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-codex-replaced-start-wait-"));
  const firstLoaded = deferred<{ data: string[] }>();
  const firstInterruptRequested = deferred<void>();
  let loadCount = 0;
  const appServer = createFakeCodexAppServer({
    "thread/loaded/list": () => {
      loadCount += 1;
      return loadCount === 1 ? firstLoaded.promise : { data: ["thread-1"] };
    },
  });
  class ColdStartSession extends CodexAppServerAgentSession {
    override async interrupt(): Promise<void> {
      const interruption = super.interrupt();
      firstInterruptRequested.resolve();
      await interruption;
    }
  }
  class ColdStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ColdStartSession(config, null, logger, async () => appServer.child);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ColdStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstStart = new ForegroundPromptStart(agent.id);
    const secondStart = new ForegroundPromptStart(agent.id);
    const firstRun = drainAsyncGenerator(
      manager.streamAgent(agent.id, "First prompt", undefined, firstStart),
    );
    await appServer.waitForRequest("thread/loaded/list");
    const firstWait = firstStart.started;
    const replacement = manager.replaceAgentRun(agent.id, "Second prompt", undefined, secondStart);
    await firstInterruptRequested.promise;
    firstLoaded.resolve({ data: ["thread-1"] });
    const replacementStream = await replacement;
    await expect(firstRun).resolves.toBeUndefined();

    const secondWait = secondStart.started;
    const replacementDrained = drainAsyncGenerator(replacementStream);
    await appServer.waitForRequest("turn/start");
    appServer.startsTurn({ threadId: "thread-1", turnId: "second-turn" });
    await expect(secondWait).resolves.toBeUndefined();
    await expect(firstWait).rejects.toThrow("its prompt was not delivered");
    appServer.completeTurn();
    await replacementDrained;
    expect(appServer.requests().filter((request) => request.method === "turn/start")).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({
          input: [expect.objectContaining({ text: "Second prompt" })],
        }),
      }),
    ]);
    appServer.assertNoErrors();
  } finally {
    firstLoaded.resolve({ data: ["thread-1"] });
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a sender's start wait follows its prompt across a stale-session retry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-start-wait-"));
  const releaseStart = deferred<void>();
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      await releaseStart.promise;
      throw new StaleProviderSessionError("stale-bridge");
    }
  }
  class StaleStartClient extends ResumeTrackingTestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }
  }
  const client = new StaleStartClient();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const startedTurns: AgentStreamEvent[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_stream" && event.event.type === "turn_started") {
      startedTurns.push(event.event);
    }
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const senderWait = dispatchStarted(
      await startAgentRun(manager, agent.id, "Retry this prompt", logger, {
        runOptions: { clientMessageId: "stale-start-wait" },
      }),
    );
    releaseStart.resolve();
    await client.waitForRetryStart();
    await manager.waitForAgentEvent(agent.id);
    expect(client.resumeOverrides).toHaveLength(1);
    expect(startedTurns).toHaveLength(1);
    expect(manager.getTimeline(agent.id).filter((item) => item.type === "user_message")).toEqual([
      expect.objectContaining({ text: "Retry this prompt", clientMessageId: "stale-start-wait" }),
    ]);
    await expect(senderWait).resolves.toBeUndefined();
  } finally {
    releaseStart.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a sender's start wait follows its prompt when the session is stale before the wait begins", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-immediate-stale-start-"));
  const resumeEntered = deferred<void>();
  const releaseResume = deferred<void>();
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new StaleProviderSessionError("stale-bridge");
    }
  }
  class StaleStartClient extends ResumeTrackingTestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      resumeEntered.resolve();
      await releaseResume.promise;
      return await super.resumeSession(handle, config);
    }
  }
  const client = new StaleStartClient();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const dispatch = await startAgentRun(manager, agent.id, "Retry this prompt", logger, {
      runOptions: { clientMessageId: "immediate-stale-start" },
    });
    // The stale start has failed and been cleared before the sender begins waiting.
    await resumeEntered.promise;
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    const senderWait = dispatchStarted(dispatch);
    releaseResume.resolve();
    await expect(senderWait).resolves.toBeUndefined();
    await client.waitForRetryStart();
    expect(manager.getTimeline(agent.id).filter((item) => item.type === "user_message")).toEqual([
      expect.objectContaining({
        text: "Retry this prompt",
        clientMessageId: "immediate-stale-start",
      }),
    ]);
  } finally {
    releaseResume.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["reload", "retry", "stale retry"])(
  "a sender's start wait rejects when its stale-session %s fails",
  async (failure) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-start-failure-"));
    const releaseStart = deferred<void>();
    class StaleStartSession extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        await releaseStart.promise;
        throw new StaleProviderSessionError("stale-bridge");
      }
    }
    class FailedRetrySession extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        if (failure === "stale retry") throw new StaleProviderSessionError("retry-bridge");
        throw new Error("retry failed");
      }
    }
    class FailedRetryClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        return new StaleStartSession(config);
      }
      override async resumeSession(): Promise<AgentSession> {
        if (failure === "reload") throw new Error("reload failed");
        return new FailedRetrySession({ provider: "codex", cwd: workdir });
      }
    }
    const manager = new AgentManager({ clients: { codex: new FailedRetryClient() }, logger });
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      const senderWait = dispatchStarted(
        await startAgentRun(manager, agent.id, "Retry this prompt", logger),
      );
      const rejection = expect(senderWait).rejects.toThrow(
        failure === "retry" ? "retry failed" : "is stale after its plugin reloaded",
      );
      releaseStart.resolve();
      await rejection;
    } finally {
      releaseStart.resolve();
      manager.prepareForShutdown();
      await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
      await manager.flushForShutdown();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a sender's start wait rejects when Stop cancels its pending stale-session retry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-retry-stop-"));
  const releaseStart = deferred<void>();
  const retryEntered = deferred<void>();
  const retryCanceled = deferred<void>();
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      await releaseStart.promise;
      throw new StaleProviderSessionError("stale-bridge");
    }
  }
  class CanceledRetrySession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      retryEntered.resolve();
      await retryCanceled.promise;
      throw new AgentTurnStartCanceledError();
    }
    override async interrupt(): Promise<void> {
      retryCanceled.resolve();
    }
  }
  class RetryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }
    override async resumeSession(): Promise<AgentSession> {
      return new CanceledRetrySession({ provider: "codex", cwd: workdir });
    }
  }
  const manager = new AgentManager({ clients: { codex: new RetryClient() }, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const senderWait = dispatchStarted(
      await startAgentRun(manager, agent.id, "Retry this prompt", logger),
    );
    const rejection = expect(senderWait).rejects.toThrow("its prompt was not delivered");
    releaseStart.resolve();
    await retryEntered.promise;
    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    await rejection;
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.getTimeline(agent.id)).toEqual([]);
  } finally {
    releaseStart.resolve();
    retryCanceled.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a sender's start wait never adopts an unlinked run after a stale start", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unlinked-start-"));
  const releaseStart = deferred<void>();
  const staleError = new StaleProviderSessionError("stale-bridge");
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      await releaseStart.promise;
      throw staleError;
    }
  }
  class RetryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }
  }
  const manager = new AgentManager({ clients: { codex: new RetryClient() }, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const senderStart = new ForegroundPromptStart(agent.id);
    const firstRun = drainAsyncGenerator(
      manager.streamAgent(agent.id, "First prompt", undefined, senderStart),
    );
    const firstFailure = expect(firstRun).rejects.toBe(staleError);
    const rejection = expect(senderStart.started).rejects.toThrow(staleError.message);
    releaseStart.resolve();
    await firstFailure;
    try {
      await manager.reloadAgentSession(agent.id);
      const otherStart = new ForegroundPromptStart(agent.id);
      const otherRun = drainAsyncGenerator(
        manager.streamAgent(agent.id, "Another sender", undefined, otherStart),
      );
      await expect(otherStart.started).resolves.toBeUndefined();
      await otherRun;
    } finally {
      senderStart.end();
    }
    await rejection;
    expect(manager.getTimeline(agent.id).filter((item) => item.type === "user_message")).toEqual(
      [],
    );
  } finally {
    releaseStart.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("acknowledged cancellation settles a pending run before it has a turn id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cancel-pending-start-"));
  const startEntered = deferred<void>();
  let rejectStart!: (error: Error) => void;
  const stalledStart = new Promise<{ turnId: string }>((_resolve, reject) => {
    rejectStart = reject;
  });

  class PendingStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      startEntered.resolve();
      return await stalledStart;
    }

    override async interrupt(): Promise<void> {}
  }

  class PendingStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new PendingStartSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new PendingStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstRun = manager.runAgent(agent.id, "start a turn");
    void firstRun.catch(() => undefined);
    await startEntered.promise;

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.hasInFlightRun(agent.id)).toBe(true);

    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

    rejectStart(new Error("released canceled start"));
    await expect(firstRun).rejects.toThrow("released canceled start");
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    rejectStart(new Error("test cleanup"));
    if (manager.getAgent("00000000-0000-4000-8000-000000000132")) {
      await manager.closeAgent("00000000-0000-4000-8000-000000000132");
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiveAgent persists archivedAt and updatedAt before emitting closed state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archive target",
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycles: string[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agent.id) {
        lifecycles.push(event.agent.lifecycle);
      }
    },
    { agentId: agent.id, replayState: false },
  );

  const { archivedAt } = await manager.archiveAgent(agent.id);
  const stored = await storage.get(agent.id);

  expect(stored).toMatchObject({
    id: agent.id,
    archivedAt,
    lastStatus: "closed",
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  });
  expect(
    Math.abs(new Date(stored!.updatedAt).getTime() - new Date(archivedAt).getTime()),
  ).toBeLessThanOrEqual(5);
  expect(lifecycles.slice(-2)).toEqual(["idle", "closed"]);
});

test("fires onAgentArchived for archived parent and cascaded children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-hook-cascade-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const archivedIds: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  manager.setAgentArchivedCallback((agentId) => {
    archivedIds.push(agentId);
  });

  const liveParent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const liveChild = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Child" },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: liveParent.id }, workspaceId: undefined },
  );

  await manager.archiveAgent(liveParent.id);
  expect([...archivedIds].sort()).toEqual([liveChild.id, liveParent.id].sort());
});

test("fires onAgentArchived for stored-only snapshot archives", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-hook-snapshot-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const archivedIds: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  manager.setAgentArchivedCallback((agentId) => {
    archivedIds.push(agentId);
  });

  const storedOnly = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored only",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(storedOnly.id);

  await manager.archiveSnapshot(storedOnly.id, new Date().toISOString());
  expect(archivedIds).toEqual([storedOnly.id]);
});

test("native archive and restore release the loaded session writer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-native-archive-writer-"));
  class WriterClient extends NativeArchiveRecordingClient {
    session: CloseRecordingTestAgentSession | undefined;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new CloseRecordingTestAgentSession(config);
      return this.session;
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return this.createSession({ provider: "codex", cwd: workdir, ...config });
    }
    override async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
      if (!this.session?.closed) throw new Error("native thread has an active writer");
      await super.archiveNativeSession(handle);
    }
    override async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
      if (!this.session?.closed) throw new Error("native thread has an active writer");
      await super.unarchiveNativeSession(handle);
    }
  }
  const client = new WriterClient();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.archiveAgent(agent.id);
    expect(client.archivedHandles).toHaveLength(1);
    // Opening archived history can retain a writer, including records archived by older daemons.
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(client.session?.closed).toBe(false);
    await manager.unarchiveSnapshot(agent.id);
    expect(client.unarchivedHandles).toHaveLength(1);
    expect((await storage.get(agent.id))?.archivedAt).toBeNull();
    expect(client.session?.closed).toBe(true);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(client.session?.closed).toBe(false);
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("unarchiveSnapshot skips native provider unarchive for active records", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unarchive-active-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Active unarchive target",
    },
    undefined,
    { workspaceId: undefined },
  );

  const unarchived = await manager.unarchiveSnapshot(agent.id);

  expect(unarchived).toBe(false);
  expect(client.unarchivedHandles).toEqual([]);
});

test("unarchiveSnapshot unarchives native provider storage before clearing archivedAt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: "workspace",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive target",
    },
    undefined,
    {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id, retained: "yes" },
    },
  );
  await manager.archiveAgent(agent.id);
  client.readArchivedAtDuringUnarchive = async () => (await storage.get(agent.id))?.archivedAt;

  const unarchived = await manager.unarchiveSnapshot(agent.id, {
    workspaceId: "ws-restored",
    labels: { [PARENT_AGENT_ID_LABEL]: null, source: "reimport" },
  });
  const stored = await storage.get(agent.id);

  expect(unarchived).toBe(true);
  expect(client.archivedHandles).toHaveLength(1);
  expect(client.unarchivedHandles).toEqual(client.archivedHandles);
  expect(client.archivedAtDuringUnarchive).toEqual(expect.any(String));
  expect(stored?.archivedAt).toBeNull();
  expect(stored?.workspaceId).toBe("ws-restored");
  expect(stored?.labels).toEqual({ retained: "yes", source: "reimport" });
});

test("unarchiveSnapshotByHandle unarchives native provider storage for the matched snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-handle-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive by handle target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  const archived = await storage.get(agent.id);
  if (!archived?.persistence) {
    throw new Error("expected archived snapshot to have persistence");
  }

  await manager.unarchiveSnapshotByHandle(archived.persistence);

  const stored = await storage.get(agent.id);
  expect(client.unarchivedHandles).toEqual(client.archivedHandles);
  expect(stored?.archivedAt).toBeNull();
});

test("unarchiveSnapshot keeps the stored record archived when native unarchive fails", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-failure-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive failure target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  client.unarchiveFailure = new Error("provider still archived");

  await expect(manager.unarchiveSnapshot(agent.id)).rejects.toThrow("provider still archived");

  const stored = await storage.get(agent.id);
  expect(stored?.archivedAt).toEqual(expect.any(String));
  expect(client.unarchivedHandles).toHaveLength(1);
});

test("archiveAgent cascade archives in-memory children with the full archive contract", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-contract-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const unrelated = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Unrelated",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.archiveAgent(parent.id);

  const storedParent = await storage.get(parent.id);
  const storedChild = await storage.get(child.id);
  const storedUnrelated = await storage.get(unrelated.id);

  expectArchivedAgentRecord(storedParent, "closed");
  expectArchivedAgentRecord(storedChild, "closed");
  expect(storedUnrelated?.archivedAt).toBeUndefined();
});

test("archiveAgent detaches an open same-workspace child instead of cascading", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-open-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Open child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "false",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "true",
      },
    },
  );

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
  expect(storedChild?.labels[DESKTOP_OPEN_AGENT_TAB_LABEL]).toBeUndefined();
  expect(storedChild?.labels[MOBILE_OPEN_AGENT_TAB_LABEL]).toBeUndefined();
  expect(manager.getAgent(child.id)?.id).toBe(child.id);
});

test("archiveAgent detaches a cross-workspace child even when its tab is closed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-cross-workspace-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  // Existing cross-workspace children can still be opened and detached on archive.
  const childId = "00000000-0000-4000-8000-000000000101";
  await storage.upsert(
    parseStoredAgentRecord({
      id: childId,
      provider: "codex",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: workdir,
      workspaceId: "workspace-b",
      title: "Cross-workspace child",
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id, [DESKTOP_OPEN_AGENT_TAB_LABEL]: "false" },
    }),
  );
  const child = await manager.createAgentFromRecord(childId);

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.workspaceId).toBe("workspace-b");
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test.each([
  { workspaceId: "workspace-b", open: "false" },
  { workspaceId: "workspace-a", open: "true" },
])(
  "archiveAgent publishes stored survivor detach updates ($workspaceId, open=$open)",
  async ({ workspaceId, open }) => {
    const artifacts = join(process.cwd(), ".artifacts");
    mkdirSync(artifacts, { recursive: true });
    const workdir = mkdtempSync(join(artifacts, "stored-child-detach-"));
    onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: storage,
      logger,
    });
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Parent" },
      undefined,
      { workspaceId: "workspace-a" },
    );
    const child = { id: "00000000-0000-4000-8000-000000000102" };
    await storage.upsert(
      parseStoredAgentRecord({
        id: child.id,
        provider: "codex",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        cwd: workdir,
        workspaceId,
        title: "Closed child",
        labels: {
          [PARENT_AGENT_ID_LABEL]: parent.id,
          [DESKTOP_OPEN_AGENT_TAB_LABEL]: open,
          team: "ios",
        },
      }),
    );
    // Unfiltered, as a session subscribes: a closed survivor's update must reach every client.
    const emittedLabels: Array<Record<string, string>> = [];
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.id === child.id) {
          emittedLabels.push(event.agent.labels);
        }
      },
      { replayState: false },
    );

    await manager.archiveAgent(parent.id);
    await manager.flush();
    unsubscribe();

    const expectedLabels = { team: "ios" };
    const storedChild = await storage.get(child.id);
    expect(storedChild?.archivedAt).toBeUndefined();
    expect(storedChild?.labels).toEqual(expectedLabels);
    expect(emittedLabels).toEqual([expectedLabels]);

    // The child is already detached; repeating detach has nothing to sever.
    const detached = await manager.detachAgent(child.id);
    expect(detached.previousParentAgentId).toBeNull();
    expect(detached.record.labels).toEqual(expectedLabels);
  },
);

test("archiveAgent re-reads a child before deciding whether to cascade", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-fresh-child-"));

  class ChildOpensAfterCascadeListStorage extends AgentStorage {
    childId: string | null = null;

    override async listActive(): Promise<StoredAgentRecord[]> {
      const records = await super.listAll();
      const parentIsArchived = records.some(
        (record) => record.id !== this.childId && Boolean(record.archivedAt),
      );
      const staleChild = records.find((record) => record.id === this.childId);
      if (parentIsArchived && staleChild) {
        await super.upsert({
          ...staleChild,
          labels: { ...staleChild.labels, [MOBILE_OPEN_AGENT_TAB_LABEL]: "true" },
        });
      }
      return records;
    }
  }

  const storage = new ChildOpensAfterCascadeListStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Late-open child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
      },
    },
  );
  storage.childId = child.id;

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test("archiveAgent cannot overtake a received child open-tab update", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-open-race-"));
  const markerWriteStarted = deferred<void>();
  const releaseMarkerWrite = deferred<void>();

  class BlockingOpenMarkerStorage extends AgentStorage {
    childId: string | null = null;

    override async applySnapshot(
      agent: ManagedAgent,
      options?: { title?: string | null; internal?: boolean },
    ): Promise<void> {
      if (agent.id === this.childId && agent.labels[MOBILE_OPEN_AGENT_TAB_LABEL] === "true") {
        markerWriteStarted.resolve();
        await releaseMarkerWrite.promise;
      }
      await super.applySnapshot(agent, options);
    }
  }

  const storage = new BlockingOpenMarkerStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Opening child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    },
  );
  storage.childId = child.id;

  const markOpen = manager.updateAgentMetadata(child.id, {
    labels: { [MOBILE_OPEN_AGENT_TAB_LABEL]: "true" },
  });
  await markerWriteStarted.promise;
  const archiveParent = manager.archiveAgent(parent.id);
  releaseMarkerWrite.resolve();
  await Promise.all([markOpen, archiveParent]);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test("archiveAgent cascade closes a running child runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-running-child-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const finishRun = deferred<void>();

  class RunningChildSession extends TestAgentSession {
    closeCalled = false;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "running-child-turn";
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await finishRun.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }

    override async close(): Promise<void> {
      this.closeCalled = true;
    }
  }

  class RunningChildClient extends TestAgentClient {
    readonly sessions: RunningChildSession[] = [];

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new RunningChildSession(config);
      this.sessions.push(session);
      return session;
    }
  }

  const client = new RunningChildClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Running Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const childSession = client.sessions[1];
  const childLifecycleEvents: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === child.id) {
        childLifecycleEvents.push(event.agent.lifecycle);
      }
    },
    { agentId: child.id, replayState: false },
  );
  const childRun = manager.streamAgent(child.id, "keep running");
  const drainChildRun = (async () => {
    for await (const _event of childRun) {
      // Drain the foreground turn while archive closes it.
    }
  })();

  await manager.waitForAgentRunStart(child.id);

  await manager.archiveAgent(parent.id);
  finishRun.resolve();
  await drainChildRun;
  unsubscribe();

  expect(childSession?.closeCalled).toBe(true);
  expect(manager.getAgent(child.id)).toBeNull();
  expect(childLifecycleEvents).toContain("closed");
});

test("archiveAgent cascade archives off-memory children with the full archive contract", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-off-memory-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Off-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const managerInternals = manager as unknown as {
    agents: Map<string, unknown>;
  };
  managerInternals.agents.delete(child.id);

  await manager.archiveAgent(parent.id);

  expectArchivedAgentRecord(await storage.get(child.id), "idle");
});

test("archiveAgent cascade notifies subscribers for in-memory and off-memory children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-notifications-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const inMemoryChild = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "In-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const offMemoryChild = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Off-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const managerInternals = manager as unknown as {
    agents: Map<string, unknown>;
  };
  managerInternals.agents.delete(offMemoryChild.id);
  const cascadedChildEvents: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state") {
        return;
      }
      if (event.agent.id === inMemoryChild.id || event.agent.id === offMemoryChild.id) {
        cascadedChildEvents.push(event.agent.id);
      }
    },
    { replayState: false },
  );

  await manager.archiveAgent(parent.id);
  unsubscribe();

  expect({
    inMemoryChildNotified: cascadedChildEvents.includes(inMemoryChild.id),
    offMemoryChildNotified: cascadedChildEvents.includes(offMemoryChild.id),
  }).toEqual({
    inMemoryChildNotified: true,
    offMemoryChildNotified: true,
  });
});

test("archiveAgent cascade surfaces partial child archive failures", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-partial-failure-"));
  const storagePath = join(workdir, "agents");
  let failingChildId: string | null = null;

  class FailingChildArchiveStorage extends AgentStorage {
    override async upsert(record: StoredAgentRecord): Promise<void> {
      if (record.id === failingChildId && record.archivedAt) {
        throw new Error(`Injected cascade archive failure for ${record.id}`);
      }
      await super.upsert(record);
    }
  }

  const storage = new FailingChildArchiveStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: "workspace" },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Failing Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  failingChildId = child.id;

  await expect(manager.archiveAgent(parent.id)).rejects.toThrow(
    `Injected cascade archive failure for ${child.id}`,
  );
});

test("turn_failed emits a system error assistant timeline message and keeps error lifecycle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-failed-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class TurnFailedSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-failed-1";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: "invalid model id",
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class TurnFailedClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TurnFailedSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new TurnFailedSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new TurnFailedClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Turn failed test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "hello")).rejects.toThrow("invalid model id");

  const snapshot = manager.getAgent(agent.id);
  expect(snapshot?.lifecycle).toBe("error");
  expect(snapshot?.lastError).toBe("invalid model id");

  const systemErrors = manager
    .getTimeline(agent.id)
    .filter(
      (item): item is Extract<AgentTimelineItem, { type: "assistant_message" }> =>
        item.type === "assistant_message" && item.text.includes("[System Error]"),
    );
  expect(systemErrors).toHaveLength(1);
  expect(systemErrors[0]?.text).toContain("invalid model id");
});

test("turn_failed surfaces provider code and diagnostic in system error message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-failed-detail-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DetailedFailureSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-detailed-fail-1";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: "Provider execution failed",
          code: "126",
          diagnostic: "No preset version installed for command claude",
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class DetailedFailureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new DetailedFailureSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new DetailedFailureSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new DetailedFailureClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Detailed failure test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "hello")).rejects.toThrow("Provider execution failed");

  expect(manager.getAgent(agent.id)?.lastError).toBe("Provider execution failed");

  const systemError = manager
    .getTimeline(agent.id)
    .find(
      (item): item is Extract<AgentTimelineItem, { type: "assistant_message" }> =>
        item.type === "assistant_message" && item.text.includes("[System Error]"),
    );
  expect(systemError?.text).toContain("Provider execution failed");
  expect(systemError?.text).toContain("code: 126");
  expect(systemError?.text).toContain("No preset version installed for command claude");
});

test("permission request notifies once without forcing unread attention state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-permission-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const releasePermissionResolution = deferred<void>();
  const mentionToken = "pmt_" + "A".repeat(39);
  const logged: string[] = [];
  const traceLogger = pino({ level: "trace" }, { write: (line) => logged.push(line) });

  class PermissionSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-perm-1";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "permission_requested",
          provider: this.provider,
          request: {
            id: "perm-1",
            provider: this.provider,
            kind: "tool",
            name: "Read file",
            title: `Approve ${mentionToken}`,
            description: `Run --grant ${mentionToken}`,
            input: { args: ["--grant", mentionToken] },
          },
          turnId,
        });
        await releasePermissionResolution.promise;
        this.pushEvent({
          type: "permission_resolved",
          provider: this.provider,
          requestId: "perm-1",
          resolution: { behavior: "allow" },
          turnId,
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }

  class PermissionClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new PermissionSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new PermissionSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: {
      codex: new PermissionClient(),
    },
    registry: storage,
    logger: traceLogger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
    onAgentAttention: ({ reason }) => {
      attentionReasons.push(reason);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Permission transition test",
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(agent.id, "permission flow");
  await stream.next(); // turn_started
  const permission = await stream.next();
  expect(permission.value).toMatchObject({
    type: "permission_requested",
    request: {
      title: "Approve [redacted]",
      description: "Run --grant [redacted]",
      input: { args: ["--grant", "[redacted]"] },
    },
  });
  expect(manager.getPendingPermissions(agent.id)[0].input).toEqual({
    args: ["--grant", mentionToken],
  });
  expect(logged.map((line) => JSON.parse(line))).toContainEqual(
    expect.objectContaining({
      msg: "agent.manager.enqueue",
      event: expect.objectContaining({
        type: "permission_requested",
        request: expect.objectContaining({ input: { args: ["--grant", "[redacted]"] } }),
      }),
    }),
  );
  expect(logged.join("")).not.toContain(mentionToken);

  const withPermissionPending = manager.getAgent(agent.id);
  expect(withPermissionPending?.pendingPermissions.size).toBe(1);
  expect(withPermissionPending?.attention).toEqual({ requiresAttention: false });

  // Release permission resolution and drain the rest of the stream
  releasePermissionResolution.resolve();
  while (!(await stream.next()).done) {
    // no-op
  }

  expect(attentionReasons).toContain("permission");
});

describe("permission expiry on session settlement", () => {
  async function setup() {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-permission-expiry-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const turnId = "turn-approval";
    const session = new (class extends TestAgentSession {
      readonly pending = new Map<string, AgentPermissionRequest>();

      request(id: string, ownerTurnId?: string) {
        const request = { id, provider: this.provider, kind: "tool", name: "Read file" } as const;
        this.pending.set(id, request);
        this.pushEvent({
          type: "permission_requested",
          provider: this.provider,
          request,
          turnId: ownerTurnId,
        });
      }

      override getPendingPermissions(): AgentPermissionRequest[] {
        return [...this.pending.values()];
      }

      override async interrupt() {
        this.pending.delete("interrupted");
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          turnId,
          reason: "Interrupted",
        });
      }

      override async close() {
        this.pending.clear();
      }
    })({ provider: "codex", cwd: workdir });
    const client = new TestAgentClient();
    vi.spyOn(client, "createSession").mockResolvedValue(session);
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    const resolutions: Array<Extract<AgentStreamEvent, { type: "permission_resolved" }>> = [];
    const snapshots: ReturnType<typeof toAgentPayload>[] = [];
    manager.subscribe(
      (event) => {
        if (event.type === "agent_stream" && event.event.type === "permission_resolved") {
          resolutions.push(event.event);
        }
        if (event.type === "agent_state") snapshots.push(toAgentPayload(event.agent));
      },
      { agentId: agent.id, replayState: false },
    );
    session.pushEvent({ type: "turn_started", provider: "codex", turnId });
    return { agent, manager, resolutions, session, snapshots, storage, turnId };
  }

  test("expires only the interrupted approval and ignores duplicate or older turn events", async () => {
    const { agent, manager, resolutions, session, snapshots, turnId } = await setup();
    session.request("interrupted", turnId);
    session.request("recoverable");
    await vi.waitFor(() => expect(manager.getPendingPermissions(agent.id)).toHaveLength(2));

    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    expect(snapshots.at(-1)?.pendingPermissions.map(({ id }) => id)).toEqual(["recoverable"]);
    expect(resolutions.map(({ requestId }) => requestId)).toEqual(["interrupted"]);
    expect(resolutions[0]?.resolution).toMatchObject({ behavior: "deny", interrupt: true });

    const nextTurn = "turn-after-approval";
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: nextTurn });
    session.request("interrupted", nextTurn);
    await vi.waitFor(() => expect(snapshots.at(-1)?.activeTurn?.turnId).toBe(nextTurn));
    session.pushEvent({
      type: "permission_resolved",
      provider: "codex",
      turnId,
      requestId: "interrupted",
      resolution: { behavior: "deny", interrupt: true },
    });
    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: nextTurn,
    });
    await vi.waitFor(() => expect(snapshots.at(-1)?.activeTurn).toBeNull());
    expect(snapshots.at(-1)?.pendingPermissions.map(({ id }) => id)).toEqual([
      "recoverable",
      "interrupted",
    ]);
    expect(resolutions.map(({ requestId }) => requestId)).toEqual(["interrupted"]);
  });

  test.each(["close", "provider failure"] as const)(
    "%s expires all displayed approvals and publishes the empty snapshot",
    async (end) => {
      const { agent, manager, resolutions, session, snapshots, storage, turnId } = await setup();
      session.request("first", turnId);
      session.request("last");
      await vi.waitFor(() => expect(manager.getPendingPermissions(agent.id)).toHaveLength(2));

      if (end === "close") {
        await manager.closeAgent(agent.id);
        expect((await storage.get(agent.id))?.lastStatus).toBe("closed");
      } else {
        session.pending.clear();
        session.pushEvent({ type: "turn_failed", provider: "codex", error: "Provider stopped" });
        await vi.waitFor(() => expect(snapshots.at(-1)?.status).toBe("error"));
      }
      expect(resolutions.map(({ requestId }) => requestId)).toEqual(["first", "last"]);
      expect(resolutions.every(({ source }) => source === "cancellation")).toBe(true);
      expect(snapshots.at(-1)).toMatchObject({
        pendingPermissions: [],
        attentionReason: end === "close" ? null : "error",
      });
    },
  );

  test("close expires an in-flight response before a late provider reply can publish", async () => {
    const { agent, manager, resolutions, session, snapshots, storage, turnId } = await setup();
    const responseEntered = deferred<void>();
    const finishResponse = deferred<void>();
    vi.spyOn(session, "respondToPermission").mockImplementation(async () => {
      responseEntered.resolve();
      await finishResponse.promise;
      session.pushEvent({
        type: "permission_resolved",
        provider: "codex",
        turnId,
        requestId: "in-flight",
        resolution: { behavior: "allow" },
      });
    });
    session.request("in-flight", turnId);
    await vi.waitFor(() => expect(manager.getPendingPermissions(agent.id)).toHaveLength(1));

    const response = manager.respondToPermission(agent.id, "in-flight", { behavior: "allow" });
    const rejected = expect(response).rejects.toMatchObject({
      code: "permission_response_expired",
    });
    await responseEntered.promise;
    try {
      await manager.closeAgent(agent.id);
    } finally {
      finishResponse.resolve();
    }
    await rejected;
    expect(resolutions).toHaveLength(1);
    expect(resolutions[0]).toMatchObject({ requestId: "in-flight", source: "cancellation" });
    expect(snapshots.at(-1)).toMatchObject({ status: "closed", pendingPermissions: [] });
    expect((await storage.get(agent.id))?.lastStatus).toBe("closed");
  });
});

test("respondToPermission updates currentModeId after plan approval", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  // Create a session that simulates plan approval mode change
  let sessionMode = "plan";
  class PlanModeTestSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private subs = new Set<(event: AgentStreamEvent) => void>();
    private turnCounter = 0;

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `plan-turn-${++this.turnCounter}`;
      setTimeout(() => {
        for (const cb of this.subs) {
          cb({ type: "turn_started", provider: this.provider, turnId });
          cb({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subs.add(callback);
      return () => {
        this.subs.delete(callback);
      };
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return { provider: this.provider, sessionId: this.id, model: null, modeId: sessionMode };
    }

    async getAvailableModes() {
      return [
        { id: "plan", label: "Plan" },
        { id: "acceptEdits", label: "Accept Edits" },
      ];
    }

    async getCurrentMode() {
      return sessionMode;
    }

    async setMode(modeId: string): Promise<void> {
      sessionMode = modeId;
    }

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(_requestId: string, response: { behavior: string }): Promise<void> {
      // Simulate what claude-agent.ts does: when plan permission is approved,
      // it calls setMode("acceptEdits") internally
      if (response.behavior === "allow") {
        sessionMode = "acceptEdits";
      }
    }

    describePersistence() {
      return { provider: this.provider, sessionId: this.id };
    }

    async interrupt(): Promise<void> {}
    async close(): Promise<void> {}
  }

  class PlanModeTestClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    resumedModeId: string | null | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new PlanModeTestSession();
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumedModeId = overrides?.modeId;
      return new PlanModeTestSession();
    }
  }

  const client = new PlanModeTestClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000112",
  });

  // Create agent in plan mode
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.currentModeId).toBe("plan");

  // Simulate a pending plan permission request
  const agent = manager.getAgent(snapshot.id)!;
  const permissionRequest = {
    id: "perm-123",
    provider: "codex" as const,
    name: "ExitPlanMode",
    kind: "plan" as const,
    input: { plan: "Test plan" },
  };
  agent.pendingPermissions.set(permissionRequest.id, permissionRequest);

  // Approve the plan permission
  await manager.respondToPermission(snapshot.id, "perm-123", {
    behavior: "allow",
  });

  // The session's mode has changed to "acceptEdits" internally
  // The manager should have updated currentModeId to reflect this
  const updatedAgent = manager.getAgent(snapshot.id);
  expect(updatedAgent?.currentModeId).toBe("acceptEdits");

  await manager.flush();
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastModeId).toBe("acceptEdits");

  // The provider-managed switch must also reach config.modeId — otherwise a
  // reload resumes the session with the stale creation-time mode ("plan").
  expect(persisted?.config?.modeId).toBe("acceptEdits");
  const reloaded = await manager.reloadAgentSession(snapshot.id);
  expect(reloaded.config.modeId).toBe("acceptEdits");
  expect(client.resumedModeId).toBe("acceptEdits");
});

test("respondToPermission applies provider option changes and refreshes runtime info after provider-managed plan approval", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class RefreshingPermissionSession extends TestAgentSession {
    private planMode = true;
    private modeId = "auto";
    private pending = [
      {
        id: "perm-plan-1",
        provider: "codex" as const,
        name: "CodexPlanApproval",
        kind: "plan" as const,
        input: { plan: "- Implement the feature" },
      },
    ];

    get controls(): AgentOptionControl[] {
      return [
        createControl({ key: "web_search", label: "Fast" }),
        createControl({ key: "plan_mode", label: "Plan" }),
      ];
    }

    override async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: "gpt-5.4",
        modeId: this.modeId,
        extra: { collaborationMode: this.planMode ? "Plan" : "Code" },
      };
    }

    override async getCurrentMode() {
      return this.modeId;
    }

    override getPendingPermissions() {
      return this.pending;
    }

    override async respondToPermission(): Promise<void> {
      this.modeId = "auto";
      this.pending = [];
      this.planMode = false;
      this.pushEvent({
        type: "options_changed",
        provider: this.provider,
        patch: { plan_mode: false },
      });
    }
  }

  class RefreshingPermissionClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new RefreshingPermissionSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new RefreshingPermissionClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      providerOptions: { web_search: true, plan_mode: true },
    },
    undefined,
    { workspaceId: undefined },
  );

  const agent = manager.getAgent(snapshot.id);
  if (!agent) {
    throw new Error("Expected managed agent");
  }
  agent.pendingPermissions.set("perm-plan-1", {
    id: "perm-plan-1",
    provider: "codex",
    name: "CodexPlanApproval",
    kind: "plan",
    input: { plan: "- Implement the feature" },
  });

  await manager.respondToPermission(snapshot.id, "perm-plan-1", {
    behavior: "allow",
    selectedActionId: "implement",
  });

  const updated = manager.getAgent(snapshot.id);
  expect(updated?.pendingPermissions.size).toBe(0);
  expect(updated?.effectiveOptions).toEqual({ web_search: true, plan_mode: false });
  expect(updated?.runtimeInfo).toMatchObject({
    model: "gpt-5.4",
    extra: { collaborationMode: "Code" },
  });

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.providerOptions).toEqual({ web_search: true, plan_mode: false });
});

test("respondToPermission emits refreshed state before permission_resolved", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-permission-order-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class OrderedPermissionSession extends TestAgentSession {
    private modeId = "plan";
    private pending = [
      {
        id: "perm-order-1",
        provider: "codex" as const,
        name: "ExitPlanMode",
        kind: "plan" as const,
        input: { plan: "- Do the work" },
      },
    ];

    get controls(): AgentOptionControl[] {
      return [createControl({ key: "web_search", label: "Fast" })];
    }

    override async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: "gpt-5.4",
        modeId: this.modeId,
      };
    }

    override async getCurrentMode() {
      return this.modeId;
    }

    override getPendingPermissions() {
      return this.pending;
    }

    override async respondToPermission(): Promise<void> {
      this.pushEvent({
        type: "options_changed",
        provider: this.provider,
        patch: { web_search: false },
      });
      this.pushEvent({
        type: "permission_resolved",
        provider: this.provider,
        requestId: "perm-order-1",
        resolution: { behavior: "allow" },
      });
      this.modeId = "acceptEdits";
      this.pending = [];
    }
  }

  class OrderedPermissionClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new OrderedPermissionSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new OrderedPermissionClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      providerOptions: { web_search: true },
    },
    undefined,
    { workspaceId: undefined },
  );

  const seen: string[] = [];
  manager.subscribe((event) => {
    if ("agentId" in event && event.agentId !== snapshot.id) {
      return;
    }
    if (event.type === "agent_state" && event.agent.id === snapshot.id) {
      seen.push(
        `state:${event.agent.currentModeId}:${String(event.agent.effectiveOptions?.web_search)}`,
      );
      return;
    }
    if (event.type === "agent_stream" && event.event.type === "permission_resolved") {
      seen.push(`resolved:${event.event.requestId}`);
    }
  });

  await manager.respondToPermission(snapshot.id, "perm-order-1", {
    behavior: "allow",
  });

  const refreshedStateIndex = seen.findIndex((entry) => entry === "state:acceptEdits:false");
  const resolvedIndex = seen.findIndex((entry) => entry === "resolved:perm-order-1");
  expect(refreshedStateIndex).toBeGreaterThanOrEqual(0);
  expect(resolvedIndex).toBeGreaterThan(refreshedStateIndex);
});

test("close during in-flight stream does not clear persistence sessionId", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CloseRaceSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private threadId: string | null = this.id;
    private closed = false;
    private subscribers = new Set<(event: AgentStreamEvent) => void>();
    private turnIdCounter = 0;

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.turnIdCounter}`;
      // Push turn_started, then block until closed
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        // The turn will be canceled when close() is called
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subscribers.add(callback);
      return () => {
        this.subscribers.delete(callback);
      };
    }

    private pushEvent(event: AgentStreamEvent): void {
      for (const cb of this.subscribers) {
        try {
          cb(event);
        } catch {
          /* isolation */
        }
      }
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.threadId,
        model: null,
        modeId: null,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return null;
    }

    async setMode(): Promise<void> {}

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      if (!this.threadId) {
        return null;
      }
      return { provider: this.provider, sessionId: this.threadId };
    }

    async interrupt(): Promise<void> {
      this.closed = true;
      // Push turn_canceled for any active turn
      if (this.turnIdCounter > 0) {
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          reason: "interrupted",
          turnId: `turn-${this.turnIdCounter}`,
        });
      }
    }

    async close(): Promise<void> {
      this.closed = true;
      this.threadId = null;
      // Push turn_canceled for any active turn
      if (this.turnIdCounter > 0) {
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          reason: "closed",
          turnId: `turn-${this.turnIdCounter}`,
        });
      }
    }
  }

  class CloseRaceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new CloseRaceSession();
    }

    async resumeSession(): Promise<AgentSession> {
      return new CloseRaceSession();
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new CloseRaceClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  await stream.next();

  await manager.closeAgent(snapshot.id);

  // Drain stream finalizer path after close().
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }

  await manager.flush();
  await storage.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.persistence?.sessionId).toBe(snapshot.persistence?.sessionId);
});

test("closeAgent persists one final closed snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-no-persist-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const applySnapshotSpy = vi.spyOn(storage, "applySnapshot");
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000112",
  });

  try {
    const snapshot = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );

    await manager.flush();
    const persistCountBeforeClose = applySnapshotSpy.mock.calls.length;

    await manager.closeAgent(snapshot.id);
    await manager.flush();

    expect(applySnapshotSpy).toHaveBeenCalledTimes(persistCountBeforeClose + 1);
  } finally {
    applySnapshotSpy.mockRestore();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle runtime cleanup honors a provider veto and resumes the saved conversation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-cleanup-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let safe = false;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = await super.createSession(config);
      session.canStopRuntime = async () => safe;
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const collect = runtimeCleanup(manager);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const now = new Date(Date.now() + 61 * 60_000);
    expect(await collect({ now })).toEqual({ collected: [], failures: [] });
    safe = true;
    expect(await collect({ now })).toEqual({ collected: [], failures: [] });
    const later = new Date(now.getTime() + 61 * 60_000);
    expect((await collect({ now: later })).collected).toEqual([
      { agentId: agent.id, provider: "codex", sessionId: agent.persistence?.sessionId },
    ]);
    expect(manager.getAgent(agent.id)).toBeNull();
    const resumed = await ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(resumed.id).toBe(agent.id);
    expect(resumed.persistence).toEqual(agent.persistence);
    await manager.runAgent(agent.id, "Continue the saved conversation");
  } finally {
    await manager.closeAgent(manager.listAgents()[0]?.id ?? "missing").catch(() => undefined);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle agents remain resident until an explicit lifecycle action closes them", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-residency-"));
  let closeCount = 0;
  let resumeCount = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const recordClose = () => {
        closeCount += 1;
      };
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          recordClose();
        }
      })(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeCount += 1;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(closeCount).toBe(0);

    await manager.runAgent(agent.id, "Continue on the resident runtime");

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(resumeCount).toBe(0);
  } finally {
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id))).catch(
      () => undefined,
    );
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiving a closed parent still cascades to its managed children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-closed-parent-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  try {
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Closed parent" },
      undefined,
      { workspaceId: "workspace" },
    );
    const child = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Managed child" },
      undefined,
      {
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        workspaceId: undefined,
      },
    );

    await manager.closeAgent(parent.id);
    await manager.archiveSnapshot(parent.id, new Date().toISOString());

    expect((await storage.get(parent.id))?.archivedAt).toEqual(expect.any(String));
    expect((await storage.get(child.id))?.archivedAt).toEqual(expect.any(String));
    expect(manager.getAgent(child.id)).toBeNull();
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("ensureUnarchivedAgentLoaded does not resume an archived agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-load-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    await manager.archiveSnapshot(agent.id, new Date().toISOString());

    await expect(
      ensureUnarchivedAgentLoaded(agent.id, {
        agentManager: manager,
        agentStorage: storage,
        logger,
      }),
    ).rejects.toThrow(`Agent is archived: ${agent.id}`);
    expect(manager.getAgent(agent.id)).toBeNull();
  } finally {
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored-only archive waits for an in-flight resume and then closes it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-resume-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const resumeStarted = deferred<void>();
  const resumeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeStarted.resolve();
      await resumeAllowed.promise;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);

    const load = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await resumeStarted.promise;
    const archive = manager.archiveSnapshot(agent.id, new Date().toISOString());
    resumeAllowed.resolve();
    await archive;

    await expect(load).resolves.toMatchObject({ id: agent.id });
    expect(manager.getAgent(agent.id)).toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
  } finally {
    resumeAllowed.resolve();
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored-only archive closes a shared resume before a later protected load returns", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-shared-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const resumeStarted = deferred<void>();
  const resumeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeStarted.resolve();
      await resumeAllowed.promise;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);

    const sharedLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await resumeStarted.promise;
    const protectedLoad = ensureUnarchivedAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    const archive = manager.archiveSnapshot(agent.id, new Date().toISOString());
    resumeAllowed.resolve();
    await archive;

    await sharedLoad;
    await expect(protectedLoad).rejects.toThrow(`Agent is archived: ${agent.id}`);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
  } finally {
    resumeAllowed.resolve();
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a shared agent load upgrades provider history hydration to broadcast", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shared-load-broadcast-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const historyStarted = deferred<void>();
  const historyAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
          historyStarted.resolve();
          await historyAllowed.promise;
          yield {
            type: "timeline",
            provider: "codex",
            item: { type: "assistant_message", text: "Recovered history" },
          };
        }
      })({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    await manager.deleteAgentState(agent.id);
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

    const quietLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await historyStarted.promise;
    const broadcastingLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      broadcastTimeline: true,
      logger,
    });
    historyAllowed.resolve();
    await Promise.all([quietLoad, broadcastingLoad]);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "agent_stream",
        agentId: agent.id,
        event: expect.objectContaining({
          type: "timeline",
          item: { type: "assistant_message", text: "Recovered history" },
        }),
      }),
    );
  } finally {
    historyAllowed.resolve();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("explicit close cancels running provider subagents before resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-closed-provider-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const parent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-running",
        title: "Provider child",
        status: "running",
      },
    });
    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-finishing",
        title: "Finishing provider child",
        status: "running",
      },
    });
    await manager.flush();

    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-finishing",
        status: "completed",
      },
    });
    await manager.closeAgent(parent.id);
    await ensureAgentLoaded(parent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });

    expect(manager.getProviderSubagent(parent.id, "provider-child-running")?.status).toBe(
      "canceled",
    );
    expect(manager.getProviderSubagent(parent.id, "provider-child-finishing")?.status).toBe(
      "completed",
    );
  } finally {
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id))).catch(
      () => undefined,
    );
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("load waits for an in-flight explicit close and creates one resumed runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-explicit-close-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    resumeCount = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumeCount += 1;
      return super.resumeSession(handle, config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000216",
      { workspaceId: undefined },
    );
    const close = manager.closeAgent(created.id);
    await closeStarted.promise;
    const loads = Promise.all([
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
    ]);

    expect(client.resumeCount).toBe(0);
    closeAllowed.resolve();
    const [first, second] = await loads;
    await close;

    expect(first.id).toBe(created.id);
    expect(second.id).toBe(created.id);
    expect(client.resumeCount).toBe(1);
  } finally {
    closeAllowed.resolve();
    await manager.closeAgent("00000000-0000-4000-8000-000000000216").catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent explicit closes tear down the runtime once", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-concurrent-close-"));
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  let closeCount = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const recordClose = () => {
        closeCount += 1;
      };
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          recordClose();
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstClose = manager.closeAgent(agent.id);
    await closeStarted.promise;
    const secondClose = manager.closeAgent(agent.id);

    closeAllowed.resolve();
    await Promise.all([firstClose, secondClose]);

    expect(closeCount).toBe(1);
  } finally {
    closeAllowed.resolve();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("close drains provider tool cleanup before retiring the runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-cleanup-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const timeline = new InMemoryAgentTimelineStore();
  class CleanupSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "cleanup-turn";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      for (const callId of ["first-tool", "second-tool"]) {
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "tool_call",
            callId,
            name: "Bash",
            detail: { type: "shell", command: "sleep 10" },
            status: "running",
            error: null,
          },
        });
      }
      return { turnId };
    }
    override async close(): Promise<void> {
      for (const callId of ["first-tool", "second-tool"]) {
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId: "cleanup-turn",
          item: {
            type: "tool_call",
            callId,
            name: "Bash",
            detail: { type: "shell", command: "sleep 10" },
            status: "canceled",
            error: null,
          },
        });
      }
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new CleanupSession(config);
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    timelineStore: timeline,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const run = drainAsyncGenerator(manager.streamAgent(agent.id, "run both tools"));
  try {
    await manager.waitForAgentRunStart(agent.id);
    await manager.flush();
    await manager.closeAgent(agent.id);
    await run;
    await manager.flush();
    expect(
      timeline
        .getItems(agent.id)
        .filter((item) => item.type === "tool_call")
        .map((item) => ({ callId: item.callId, status: item.status })),
    ).toEqual([
      { callId: "first-tool", status: "canceled" },
      { callId: "second-tool", status: "canceled" },
    ]);
    expect((await storage.get(agent.id))?.lastStatus).toBe("closed");
  } finally {
    await manager.closeAgent(agent.id).catch(() => undefined);
    await run;
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider close failure retains the runtime for cleanup instead of allowing another writer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-failure-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          throw new Error("provider cleanup failed");
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000217",
      { workspaceId: undefined },
    );
    await expect(manager.closeAgent(created.id)).rejects.toThrow("provider cleanup failed");
    expect(manager.getAgent(created.id)?.session).toBe(created.session);
    const stored = await storage.get(created.id);
    expect(stored).toMatchObject({ lastStatus: "idle" });
    expect(stored?.archivedAt).toBeFalsy();

    await expect(
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
    ).resolves.toMatchObject({ id: created.id, lifecycle: "idle" });
  } finally {
    await manager.closeAgent("00000000-0000-4000-8000-000000000217").catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("hydrateTimeline keeps provider user_message items when no canonical user history exists", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-keep-user-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class HistoryWithUserMessagesSession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "hello from user", messageId: "msg_history_1" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "hi there" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "second question", messageId: "msg_history_2" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "second answer" },
      };
    }
  }

  class HistoryUserMessageClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistoryWithUserMessagesSession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      throw new Error("Not used in this test");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new HistoryUserMessageClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000203",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  const timeline = manager.getTimeline(snapshot.id);
  const userMessages = timeline.filter((item) => item.type === "user_message");
  const assistantMessages = timeline.filter((item) => item.type === "assistant_message");
  expect(userMessages).toHaveLength(2);
  expect(assistantMessages).toHaveLength(2);
});

test("hydrateTimeline preserves provider replay timestamps and marks missing ones untrusted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-timestamps-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class TimestampedHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        timestamp: "2026-05-01T10:00:00.000Z",
        item: { type: "user_message", text: "hello", messageId: "msg_history_1" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "no original timestamp" },
      };
    }
  }

  class TimestampedHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TimestampedHistorySession(config);
    }

    async resumeSession(): Promise<AgentSession> {
      throw new Error("Not used in this test");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new TimestampedHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000204",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });
  const timeline = manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 0 }).rows;

  expect(timeline).toHaveLength(2);
  expect(timeline[0]).toMatchObject({
    timestamp: "2026-05-01T10:00:00.000Z",
    item: { type: "user_message", text: "hello", messageId: "msg_history_1" },
  });
  expect(timeline[1]?.timestamp).toEqual(expect.any(String));
});

test("provider user_message is recorded from the live stream", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-no-prior-record-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  // Session whose live turn yields a user_message without prior canonical recording
  class UnexpectedUserMessageSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-unexpected-1";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      // Provider yields a staged user_message without client identity (e.g., system continuation).
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "continuation prompt" },
        turnId,
      });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "continuation reply" },
        turnId,
      });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      return { turnId };
    }
  }

  class UnexpectedUserMsgClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    async isAvailable(): Promise<boolean> {
      return true;
    }
    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnexpectedUserMessageSession(config);
    }
    async resumeSession(): Promise<AgentSession> {
      throw new Error("unused");
    }
  }

  const manager = new AgentManager({
    clients: { codex: new UnexpectedUserMsgClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000401",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, "do something");

  const timeline = manager.getTimeline(snapshot.id);
  const userMessages = timeline.filter((item) => item.type === "user_message");

  // Provider's user_message should be recorded (no canonical to dedup against)
  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("continuation prompt");
});

test("canonical submitted prompt keeps wire identity while rewind resolves provider identity", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-submitted-prompt-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowProviderEcho = deferred<void>();

  class SubmittedUserMessageSession extends TestAgentSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindConversation: true,
    };
    readonly rewindMessageIds: string[] = [];
    interruptCount = 0;

    override async startTurn(
      prompt: AgentPromptInput,
      options?: AgentRunOptions,
    ): Promise<{ turnId: string }> {
      const turnId = "turn-submitted-user-message";
      const text = typeof prompt === "string" ? prompt : "";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: { type: "assistant_message", text: "output before provider echo" },
        });
        await allowProviderEcho.promise;
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "user_message",
            text,
            messageId: "provider-message-1",
            clientMessageId: options?.clientMessageId,
          },
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interruptCount += 1;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "turn-submitted-user-message",
      });
    }

    async revertConversation({ messageId }: { messageId: string }): Promise<void> {
      this.rewindMessageIds.push(messageId);
    }
  }

  class SubmittedUserMessageClient extends TestAgentClient {
    session: SubmittedUserMessageSession | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new SubmittedUserMessageSession(config);
      return this.session;
    }
  }

  const client = new SubmittedUserMessageClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000402",
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { replayState: false });
  const streamEvents = () =>
    events.flatMap((event) => {
      if (event.type !== "agent_stream") return [];
      if (event.event.type !== "timeline") return [{ type: event.event.type }];
      const item = event.event.item;
      return [
        {
          type: item.type,
          seq: event.seq,
          ...(item.type === "user_message"
            ? {
                text: item.text,
                clientMessageId: item.clientMessageId,
                messageId: item.messageId,
              }
            : {}),
        },
      ];
    });

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    const run = manager.runAgent(snapshot.id, "hello from composer", {
      clientMessageId: "msg-client-1",
    });
    await manager.waitForAgentRunStart(snapshot.id);

    await expect(manager.rewind(snapshot.id, "msg-client-1", "conversation")).rejects.toThrow(
      "Cannot rewind before the provider acknowledges the submitted prompt",
    );
    expect(client.session?.interruptCount).toBe(0);

    allowProviderEcho.resolve();
    expect(await run).toMatchObject({ canceled: false });

    expect(streamEvents()).toEqual([
      { type: "turn_started" },
      {
        type: "user_message",
        seq: 1,
        text: "hello from composer",
        clientMessageId: "msg-client-1",
        messageId: "msg-client-1",
      },
      { type: "assistant_message", seq: 2 },
      { type: "turn_completed" },
    ]);

    const timeline = manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 20 }).rows;
    expect(timeline).toMatchObject([
      {
        seq: 1,
        timestamp: expect.any(String),
        providerMessageId: "provider-message-1",
        turnId: "turn-submitted-user-message",
        item: {
          type: "user_message",
          text: "hello from composer",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
        },
      },
      {
        seq: 2,
        timestamp: expect.any(String),
        turnId: "turn-submitted-user-message",
        item: { type: "assistant_message", text: "output before provider echo" },
      },
    ]);

    await manager.rewind(snapshot.id, "msg-client-1", "conversation");
    await manager.rewind(snapshot.id, "provider-native-message", "conversation");
    expect(client.session?.rewindMessageIds).toEqual([
      "provider-message-1",
      "provider-native-message",
    ]);
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("authoritative timeline records a daemon-handled submitted prompt before its output", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-daemon-handled-prompt-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const commandCompleted = deferred<void>();

  class DaemonHandledPromptSession extends TestAgentSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindConversation: true,
    };

    override tryHandleOutOfBand(prompt: AgentPromptInput) {
      if (prompt !== "/handled") return null;
      return {
        run: async ({ emit }: { emit: (event: AgentStreamEvent) => void }) => {
          emit({
            type: "timeline",
            provider: this.provider,
            item: { type: "assistant_message", text: "Handled by the daemon" },
          });
          commandCompleted.resolve();
        },
      };
    }
  }

  class DaemonHandledPromptClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new DaemonHandledPromptSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new DaemonHandledPromptClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000403",
  });

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), {
      agentId: snapshot.id,
      replayState: false,
    });

    await startAgentRun(manager, snapshot.id, "/handled", logger, {
      runOptions: { clientMessageId: "msg-client-daemon-handled" },
    });
    await commandCompleted.promise;

    expect(
      events.flatMap((event) =>
        event.type === "agent_stream" && event.event.type === "timeline" ? [event.event.item] : [],
      ),
    ).toEqual([
      {
        type: "user_message",
        text: "/handled",
        clientMessageId: "msg-client-daemon-handled",
      },
      { type: "assistant_message", text: "Handled by the daemon" },
    ]);

    const timeline = manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 20 }).rows;
    expect(timeline.map((row) => row.item)).toEqual([
      {
        type: "user_message",
        text: "/handled",
        clientMessageId: "msg-client-daemon-handled",
      },
      { type: "assistant_message", text: "Handled by the daemon" },
    ]);
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("tryRunOutOfBand gives providers the command another agent sent, not its envelope", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-agent-out-of-band-"));
  const seenPrompts: AgentPromptInput[] = [];
  const acceptanceOrder: string[] = [];

  class SlashCommandSession extends TestAgentSession {
    override tryHandleOutOfBand(prompt: AgentPromptInput) {
      seenPrompts.push(prompt);
      return prompt === "/handled"
        ? {
            run: async () => {
              acceptanceOrder.push("run");
            },
          }
        : null;
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new SlashCommandSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    const fromAgent = prepareAgentMessage("/handled", { kind: "agent-message", agentId: "sender" });
    expect(
      await manager.tryRunOutOfBand(agent.id, fromAgent.prompt, undefined, () => {
        acceptanceOrder.push("accepted");
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(acceptanceOrder).toEqual(["accepted", "run"]));
    expect(seenPrompts).toEqual(["/handled"]);

    // A human who pastes an envelope gets it quoted, and it stays a plain prompt.
    const pasted = prepareAgentMessage(String(fromAgent.prompt));
    expect(
      await manager.tryRunOutOfBand(agent.id, pasted.prompt, undefined, () => {
        acceptanceOrder.push("unexpected");
      }),
    ).toBe(false);
    expect(acceptanceOrder).toEqual(["accepted", "run"]);
    expect(seenPrompts.at(-1)).toBe(pasted.prompt);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("automatic out-of-band recovery waits for the provider handoff", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-recovery-handoff-"));
  const order: string[] = [];
  const recordProviderOutcome = vi.fn(async () => {});

  class RecoveryCommandSession extends TestAgentSession {
    override tryHandleOutOfBand(prompt: AgentPromptInput) {
      if (prompt !== "/recovery") return null;
      return {
        run: async ({
          beforeProviderDispatch,
          onProviderOutcome,
        }: {
          beforeProviderDispatch?: () => Promise<void>;
          onProviderOutcome?: (outcome?: "accepted" | "unknown") => void | Promise<void>;
        }) => {
          order.push("run");
          await beforeProviderDispatch?.();
          order.push("provider-request");
          await onProviderOutcome?.("accepted");
        },
      };
    }
  }
  class RecoveryCommandClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new RecoveryCommandSession(config);
    }
  }

  const manager = new AgentManager({ clients: { codex: new RecoveryCommandClient() }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await manager.tryRunOutOfBand(
      agent.id,
      "/recovery",
      { recoveryIntent: "automatic" },
      () => order.push("accepted"),
      {
        waitForProviderOutcome: true,
        assertAllowed: () => {},
        onProviderOutcome: recordProviderOutcome,
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual(["run", "accepted", "provider-request"]);
    expect(recordProviderOutcome).toHaveBeenCalledExactlyOnceWith("accepted");
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("replaceAgentRun succeeds when foreground turn terminal event is never delivered", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-fg-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowSecondRunToEnd = deferred<void>();

  // Session where the first foreground turn never emits a terminal event
  // (simulates the claude-agent pendingInterruptAbort suppression bug),
  // and interrupt() does not produce events either.
  class StaleForegroundSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      const turnNum = this.turnIdCounter;

      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        if (turnNum === 1) {
          // First turn: emit turn_started but NEVER emit a terminal event.
          // This simulates the provider suppressing the result.
        } else {
          // Subsequent turns: complete normally
          await allowSecondRunToEnd.promise;
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interrupted = true;
      // No events produced — the terminal event was suppressed
    }
  }

  class StaleForegroundClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleForegroundSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new StaleForegroundClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000500",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  // Start first foreground run — it will hang (no terminal event)
  const firstRun = manager.streamAgent(snapshot.id, "hanging prompt");
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Draining — will hang until force-cleaned
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const beforeReplace = manager.getAgent(snapshot.id);
  expect(beforeReplace?.lifecycle).toBe("running");
  expect(beforeReplace?.activeForegroundTurnId).toBe("turn-1");

  // Replace the hung run. cancelAgentRun will time out after 2s because
  // no terminal event arrives. After the fix, it should force-clear the
  // stale foreground state so streamAgent can proceed.
  const secondRun = await manager.replaceAgentRun(snapshot.id, "replacement prompt");
  const collectedEvents: AgentStreamEvent[] = [];
  const secondRunDrain = (async () => {
    for await (const event of secondRun) {
      collectedEvents.push(event);
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);
  allowSecondRunToEnd.resolve();

  await secondRunDrain;
  await firstRunDrain;

  expect(collectedEvents.some((e) => e.type === "turn_completed")).toBe(true);
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
  expect(manager.getAgent(snapshot.id)?.activeForegroundTurnId).toBeNull();
}, 10_000);

class RecordingPersistedAgentsClient implements AgentClient {
  readonly capabilities = TEST_CAPABILITIES;
  calls = 0;

  constructor(public readonly provider: AgentProvider) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    throw new Error(`unexpected createSession for ${this.provider}`);
  }

  async resumeSession(): Promise<AgentSession> {
    throw new Error(`unexpected resumeSession for ${this.provider}`);
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async listImportableSessions() {
    this.calls += 1;
    return [
      {
        providerHandleId: `${this.provider}-session`,
        cwd: "/tmp/recent",
        title: null,
        lastActivityAt: new Date("2026-01-01T00:00:00Z"),
        firstPromptPreview: null,
        lastPromptPreview: null,
      },
    ];
  }
}

test.each([
  [
    "disabled",
    "claude",
    "codex",
    {
      claude: { enabled: true, derivedFromProviderId: null },
      codex: { enabled: false, derivedFromProviderId: null },
    },
  ],
  [
    "awaiting discovery",
    "claude",
    "codex",
    {
      claude: { enabled: true },
      codex: { enabled: true, isDiscoveryDeferred: () => true },
    },
  ],
])(
  "listImportableSessions skips %s providers in fan-out",
  async (_reason, includedProvider, skippedProvider, providerDefinitions) => {
    const includedClient = new RecordingPersistedAgentsClient(includedProvider);
    const skippedClient = new RecordingPersistedAgentsClient(skippedProvider);
    const manager = new AgentManager({
      clients: { [includedProvider]: includedClient, [skippedProvider]: skippedClient },
      providerDefinitions,
      logger,
    });

    const result = await manager.listImportableSessions();

    expect(includedClient.calls).toBe(1);
    expect(skippedClient.calls).toBe(0);
    expect(result.sessions.map((d) => d.provider)).toEqual([includedProvider]);
  },
);

test("listImportableSessions includes derived providers that list persisted agents", async () => {
  const claudeClient = new RecordingPersistedAgentsClient("claude");
  const ompClient = new RecordingPersistedAgentsClient("omp");
  const manager = new AgentManager({
    clients: { claude: claudeClient, omp: ompClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      omp: { enabled: true, derivedFromProviderId: "pi" },
    },
    logger,
  });

  const result = await manager.listImportableSessions();

  expect(claudeClient.calls).toBe(1);
  expect(ompClient.calls).toBe(1);
  expect(result.sessions.map((d) => d.provider).sort()).toEqual(["claude", "omp"]);
});

test("listImportableSessions narrows to the providerFilter when supplied", async () => {
  const claudeClient = new RecordingPersistedAgentsClient("claude");
  const codexClient = new RecordingPersistedAgentsClient("codex");
  const manager = new AgentManager({
    clients: { claude: claudeClient, codex: codexClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      codex: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions({
    providerFilter: new Set(["claude"]),
  });

  expect(claudeClient.calls).toBe(1);
  expect(codexClient.calls).toBe(0);
  expect(result.sessions.map((d) => d.provider)).toEqual(["claude"]);
});

test("listImportableSessions skips providers that lack supportsSessionListing even when row listing is defined", async () => {
  const listableClient = new RecordingPersistedAgentsClient("claude");
  const nonListableClient = new RecordingPersistedAgentsClient("acp");
  // Override capabilities to remove session listing support
  Object.defineProperty(nonListableClient, "capabilities", {
    value: {
      ...TEST_CAPABILITIES,
      supportsSessionListing: false,
    },
  });

  const manager = new AgentManager({
    clients: { claude: listableClient, acp: nonListableClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      acp: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions();

  expect(listableClient.calls).toBe(1);
  expect(nonListableClient.calls).toBe(0);
  expect(result.sessions.map((d) => d.provider)).toEqual(["claude"]);
});

test("listImportableSessions returns healthy rows alongside thrown and timed-out provider errors", async () => {
  vi.useFakeTimers();
  try {
    const healthyClient = new RecordingPersistedAgentsClient("claude");
    const failingClient = new RecordingPersistedAgentsClient("codex");
    failingClient.listImportableSessions = async () => {
      throw new Error("codex listing failed");
    };
    const hangingClient = new RecordingPersistedAgentsClient("pi");
    hangingClient.listImportableSessions = async () => await new Promise(() => undefined);
    const manager = new AgentManager({
      clients: { claude: healthyClient, codex: failingClient, pi: hangingClient },
      providerDefinitions: {
        claude: { enabled: true, derivedFromProviderId: null },
        codex: { enabled: true, derivedFromProviderId: null },
        pi: { enabled: true, derivedFromProviderId: null },
      },
      logger,
    });

    const resultPromise = manager.listImportableSessions();
    await vi.advanceTimersByTimeAsync(90_000);

    await expect(resultPromise).resolves.toEqual({
      sessions: [
        {
          provider: "claude",
          providerHandleId: "claude-session",
          cwd: "/tmp/recent",
          title: null,
          lastActivityAt: new Date("2026-01-01T00:00:00Z"),
          firstPromptPreview: null,
          lastPromptPreview: null,
        },
      ],
      providerErrors: [
        { provider: "codex", message: "codex listing failed" },
        {
          provider: "pi",
          message: "Timed out listing importable sessions for provider 'pi' after 90000ms",
        },
      ],
    });
  } finally {
    vi.useRealTimers();
  }
});

test("listImportableSessions searches every provider result before global ranking", async () => {
  const client = new RecordingPersistedAgentsClient("claude");
  client.listImportableSessions = async () => [
    ...Array.from({ length: 25 }, (_, index) => ({
      providerHandleId: `non-match-${index}`,
      cwd: "/tmp/other",
      title: "Other work",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date(`2026-04-${String(index + 2).padStart(2, "0")}T00:00:00.000Z`),
    })),
    {
      providerHandleId: "title-match",
      cwd: "/tmp/archive",
      title: "Invoice cleanup",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T04:00:00.000Z"),
    },
    {
      providerHandleId: "first-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPromptPreview: "Investigate invoice totals",
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
    },
    {
      providerHandleId: "last-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPromptPreview: null,
      lastPromptPreview: "Finish invoice export",
      lastActivityAt: new Date("2026-04-01T02:00:00.000Z"),
    },
    {
      providerHandleId: "cwd-match",
      cwd: "/tmp/invoice-service",
      title: "Unrelated",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T01:00:00.000Z"),
    },
  ];
  const manager = new AgentManager({
    clients: { claude: client },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions({
    query: "INVOICE",
    limit: 10,
    scanLimit: 500,
  });

  expect(result.sessions.map((session) => session.providerHandleId)).toEqual([
    "title-match",
    "first-prompt-match",
    "last-prompt-match",
    "cwd-match",
  ]);
});

test("system-injected prompts appear as trigger tools in the live timeline", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-envelope-live-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "user_message",
        text: formatSystemNotificationPrompt("child finished"),
      },
      { type: "user_message", text: "plain user message" },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000005a1",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, "do something");

  const timeline = manager.getTimeline(snapshot.id);
  expect(timeline).toContainEqual(
    expect.objectContaining({ type: "tool_call", name: "heartbeat", status: "completed" }),
  );
  const userMessages = timeline.filter((item) => item.type === "user_message");

  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("plain user message");
});

test("system-injected prompts appear as trigger tools during history replay", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-envelope-history-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const codex = fakeCodexEmitting({
    historyItems: [
      {
        type: "user_message",
        text: formatSystemNotificationPrompt("schedule fired"),
        messageId: "msg_history_envelope",
      },
      {
        type: "user_message",
        text: "real user message",
        messageId: "msg_history_real",
      },
      { type: "assistant_message", text: "reply" },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000005a2",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.hydrateTimelineFromProvider(snapshot.id, { force: true });

  const timeline = manager.getTimeline(snapshot.id);
  expect(timeline).toContainEqual(
    expect.objectContaining({ type: "tool_call", name: "heartbeat", status: "completed" }),
  );
  const userMessages = timeline.filter((item) => item.type === "user_message");

  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("real user message");
});

function completedTurns(events: AgentManagerEvent[]) {
  return events.flatMap((event) =>
    event.type === "agent_stream" && event.event.type === "turn_completed" ? [event.event] : [],
  );
}

test("a completed turn's metrics go out with the turn and stay on its footer row", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-metrics-"));
  const store = new RecordingTimelineStore();
  const metrics: AgentMetric[] = [
    { label: "Model", value: "GPT-5.4" },
    { label: "Cache", value: "82%", tone: "ok" },
  ];
  const manager = new AgentManager({
    clients: {
      codex: fakeCodexEmitting({
        turnItems: [
          { type: "assistant_message", text: "Working" },
          {
            type: "tool_call",
            callId: "call-1",
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "unknown", input: null, output: null },
          },
          { type: "assistant_message", text: "Done" },
        ],
        turnMetrics: metrics,
      }),
    },
    durableTimelineStore: store,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

  await manager.runAgent(agent.id, { text: "go" });
  await manager.flush();

  expect(completedTurns(events)).toEqual([
    { type: "turn_completed", provider: "codex", turnId: "turn-fake-codex", metrics },
  ]);
  const stamped = { item: { type: "assistant_message", text: "Done" }, turnMetrics: metrics };
  expect(manager.fetchTimeline(agent.id).rows.filter((row) => row.turnMetrics)).toEqual([
    expect.objectContaining(stamped),
  ]);
  expect((await manager.getTimelineRows(agent.id)).filter((row) => row.turnMetrics)).toEqual([
    expect.objectContaining(stamped),
  ]);
  await manager.closeAgent(agent.id);
});

test.each<{
  name: string;
  model?: string;
  turnMetrics?: AgentMetric[];
  expected: AgentMetric[] | undefined;
}>([
  {
    name: "leads with the agent's model when the provider names none",
    model: "gpt-5.4",
    turnMetrics: [{ label: "Elapsed", value: "1.2s" }],
    expected: [
      { label: "Model", value: "gpt-5.4" },
      { label: "Elapsed", value: "1.2s" },
    ],
  },
  {
    name: "shows the agent's model for a provider that reports no metrics",
    model: "gpt-5.4",
    expected: [{ label: "Model", value: "gpt-5.4" }],
  },
  {
    name: "keeps the provider's own model row",
    model: "gpt-5.4",
    turnMetrics: [{ label: "MODEL", value: "GPT-5.4 (fast)" }],
    expected: [{ label: "MODEL", value: "GPT-5.4 (fast)" }],
  },
  {
    name: "sends no metrics when neither the provider nor the agent names a model",
    expected: undefined,
  },
])("a live turn $name", async ({ model, turnMetrics, expected }) => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-model-"));
  const manager = new AgentManager({
    clients: {
      codex: fakeCodexEmitting({
        turnItems: [{ type: "assistant_message", text: "Done" }],
        turnMetrics,
      }),
    },
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir, model }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

  await manager.runAgent(agent.id, { text: "go" });

  expect(completedTurns(events).map((event) => event.metrics)).toEqual([expected]);
  expect(manager.fetchTimeline(agent.id).rows.at(-1)?.turnMetrics).toEqual(expected);
  await manager.closeAgent(agent.id);
});

test.each(["first load", "forced refresh"])(
  "turn metrics in provider history return to their footer rows on %s",
  async (path) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-metrics-"));
    const first: AgentMetric[] = [{ label: "Model", value: "GPT-5.4" }];
    const second: AgentMetric[] = [{ label: "Elapsed", value: "4.0s" }];
    const tool: AgentTimelineItem = {
      type: "tool_call",
      callId: "call-1",
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    };
    const history: AgentStreamEvent[] = [
      { type: "timeline", provider: "codex", item: { type: "user_message", text: "one" } },
      { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "A1" } },
      { type: "turn_completed", provider: "codex", turnId: "old-1", metrics: first },
      { type: "timeline", provider: "codex", item: { type: "user_message", text: "two" } },
      { type: "timeline", provider: "codex", item: tool },
      { type: "turn_completed", provider: "codex", turnId: "old-2", metrics: second },
      { type: "timeline", provider: "codex", item: { type: "user_message", text: "three" } },
      { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "A3" } },
      { type: "turn_completed", provider: "codex", turnId: "old-3" },
    ];
    const manager = new AgentManager({
      clients: { codex: fakeCodexEmitting({ history }) },
      logger,
    });
    // The agent's model is known, but a replayed turn may have run on another one.
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );

    if (path === "forced refresh") {
      await manager.hydrateTimelineFromProvider(agent.id, { force: true });
    } else {
      await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
      await manager.hydrateTimelineFromProvider(agent.id);
    }

    expect(manager.fetchTimeline(agent.id).rows.map((row) => row.turnMetrics ?? null)).toEqual([
      null,
      first,
      null,
      second,
      null,
      null,
    ]);
    await manager.closeAgent(agent.id);
  },
);

test.each(["first load", "forced refresh"])(
  "session metrics in provider history show the provider's latest totals on %s",
  async (path) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-session-metrics-"));
    const latest: AgentMetric[] = [{ label: "Cost", value: "$0.42" }];
    const history: AgentStreamEvent[] = [
      {
        type: "session_metrics_updated",
        provider: "codex",
        metrics: [{ label: "Cost", value: "$0.10" }],
      },
      { type: "timeline", provider: "codex", item: { type: "user_message", text: "one" } },
      { type: "session_metrics_updated", provider: "codex", metrics: latest },
    ];
    const manager = new AgentManager({
      clients: { codex: fakeCodexEmitting({ history }) },
      logger,
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

    if (path === "forced refresh") {
      await manager.hydrateTimelineFromProvider(agent.id, { force: true });
    } else {
      await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
      await manager.hydrateTimelineFromProvider(agent.id);
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "agent_state",
        agent: expect.objectContaining({ sessionMetrics: latest }),
      }),
    );
    expect(manager.getAgent(agent.id)?.sessionMetrics).toEqual(latest);
    await manager.closeAgent(agent.id);
  },
);

test("session metrics reach the agent snapshot, stay off the stream, and survive a restart", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-session-metrics-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });
  const metrics: AgentMetric[] = [
    { label: "Cost", value: "$1.23" },
    { label: "Cache", value: "82%", tone: "ok" },
  ];

  client.sessions[0].pushEvent({ type: "session_metrics_updated", provider: "codex", metrics });
  await manager.flush();

  expect(toAgentPayload(manager.getAgent(agent.id)!).sessionMetrics).toEqual(metrics);
  expect(events.filter((event) => event.type === "agent_stream")).toEqual([]);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "agent_state",
      agent: expect.objectContaining({ sessionMetrics: metrics }),
    }),
  );

  await manager.reloadAgentSession(agent.id);
  expect(manager.getAgent(agent.id)?.sessionMetrics).toEqual(metrics);

  await manager.closeAgent(agent.id);
  await manager.flush();
  const restarted = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const record = await storage.get(agent.id);
  expect(record?.sessionMetrics).toEqual(metrics);
  const resumed = await restarted.resumeAgentFromPersistence(
    record!.persistence!,
    { cwd: workdir },
    agent.id,
  );
  expect(toAgentPayload(resumed).sessionMetrics).toEqual(metrics);
  await restarted.closeAgent(agent.id);
});

test("commandMayHaveChangedExternalState matches remote-state commands", () => {
  // GitHub PR operations (remote, no local file changes)
  expect(commandMayHaveChangedExternalState("gh pr merge 123")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr close 123")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr create")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr edit 123")).toBe(true);
  expect(commandMayHaveChangedExternalState('gh pr comment 123 -b "lgtm"')).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr review 123 -a")).toBe(true);
  // Git remote operations (local refs unchanged)
  expect(commandMayHaveChangedExternalState("git push origin main")).toBe(true);
  expect(commandMayHaveChangedExternalState("git fetch origin")).toBe(true);
});

test("commandMayHaveChangedExternalState ignores local or read-only commands", () => {
  // Local git mutations — already caught by file watchers on .git/HEAD
  expect(commandMayHaveChangedExternalState("git commit -m 'hello'")).toBe(false);
  expect(commandMayHaveChangedExternalState("git checkout main")).toBe(false);
  expect(commandMayHaveChangedExternalState("git merge feature")).toBe(false);
  expect(commandMayHaveChangedExternalState("git rebase main")).toBe(false);
  expect(commandMayHaveChangedExternalState("git reset --hard HEAD~1")).toBe(false);
  // git pull includes a merge/rebase that changes local refs → watchers catch it
  expect(commandMayHaveChangedExternalState("git pull origin main")).toBe(false);
  // Read-only gh commands
  expect(commandMayHaveChangedExternalState("gh pr view 123")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh pr list")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh auth status")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh repo view")).toBe(false);
  // Miscellaneous local commands
  expect(commandMayHaveChangedExternalState("git status")).toBe(false);
  expect(commandMayHaveChangedExternalState("ls -la")).toBe(false);
  expect(commandMayHaveChangedExternalState("cat file.txt")).toBe(false);
  expect(commandMayHaveChangedExternalState("npm install")).toBe(false);
  expect(commandMayHaveChangedExternalState("npm publish")).toBe(false);
});

test("onWorkspaceStateMayHaveChanged is called when a completed shell tool call may have changed external state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "completed",
        detail: { type: "shell", command: "gh pr merge 123 --squash" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, "merge it");

  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledTimes(1);
  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledWith({ cwd: workdir });
});

test("onWorkspaceStateMayHaveChanged is not called for non-shell tool calls", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "/tmp/foo.txt" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, "read it");

  expect(onWorkspaceStateMayHaveChanged).not.toHaveBeenCalled();
});

test("onWorkspaceStateMayHaveChanged is not called for running shell tool calls", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "running",
        detail: { type: "shell", command: "gh pr merge 123 --squash" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, "merge it");

  expect(onWorkspaceStateMayHaveChanged).not.toHaveBeenCalled();
});

test("concurrent native restores run once before resuming the same agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unarchive-ownership-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const restoreStarted = deferred<void>();
  const restoreAllowed = deferred<void>();
  const operations: string[] = [];
  const client = new (class extends TestAgentClient {
    async unarchiveNativeSession(): Promise<void> {
      operations.push("restore");
      restoreStarted.resolve();
      await restoreAllowed.promise;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      _launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> {
      operations.push(`resume:${options?.purpose}`);
      return super.resumeSession(handle, config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  let agentId: string | undefined;
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = created.id;
    await manager.archiveAgent(agentId);
    const first = manager.unarchiveSnapshot(agentId);
    await restoreStarted.promise;
    const second = manager.unarchiveSnapshot(agentId);
    const load = ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    restoreAllowed.resolve();
    await Promise.all([first, second, load]);
    expect(operations).toEqual(["restore", "resume:interactive"]);
    expect((await storage.get(agentId))?.archivedAt).toBeNull();
    expect(manager.getAgent(agentId)?.persistence?.sessionId).toBe(created.persistence?.sessionId);
  } finally {
    restoreAllowed.resolve();
    if (agentId) await manager.closeAgent(agentId);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("commits startup notices once on create and after restored history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-startup-notice-"));
  const notice: AgentTimelineItem = { type: "notification", level: "info", message: "Runtime v2" };
  const history: AgentTimelineItem = { type: "assistant_message", text: "Existing conversation" };
  const toolOutput: AgentTimelineItem = {
    type: "tool_call",
    callId: "startup-output",
    name: "shell",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command: "print output",
      output: "x".repeat(1024 * 1024),
      exitCode: 0,
    },
  };
  const limitedToolOutput = limitAgentTimelineItemContent(toolOutput);
  class NotifyingSession extends TestAgentSession {
    readonly initialTimeline = [{ item: notice, timestamp: "2026-09-22T00:00:00.000Z" }];
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: history,
        timestamp: "2026-09-21T00:00:00.000Z",
      };
      yield {
        type: "timeline",
        provider: "codex",
        item: toolOutput,
        timestamp: "2026-09-21T01:00:00.000Z",
      };
      yield { type: "timeline", provider: "codex", ...this.initialTimeline[0] };
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new NotifyingSession(config);
    }
    override async resumeSession() {
      return new NotifyingSession({ provider: "codex", cwd: workdir });
    }
  })();
  const store = new RecordingTimelineStore();
  const manager = new AgentManager({
    clients: { codex: client },
    durableTimelineStore: store,
    logger,
  });
  const ids: string[] = [];
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {});
    ids.push(created.id);
    expect((await manager.getTimelineRows(created.id)).map((row) => row.item)).toEqual([notice]);
    const resumed = await manager.resumeAgentFromPersistence({
      provider: "codex",
      sessionId: "existing",
      metadata: { cwd: workdir },
    });
    ids.push(resumed.id);
    await manager.hydrateTimelineFromProvider(resumed.id);
    expect((await manager.getTimelineRows(resumed.id)).map((row) => row.item)).toEqual([
      history,
      limitedToolOutput,
      notice,
    ]);
    await manager.hydrateTimelineFromProvider(resumed.id, { force: true });
    expect((await manager.getTimelineRows(resumed.id)).map((row) => row.item)).toEqual([
      history,
      limitedToolOutput,
      notice,
    ]);
    await manager.flush();
    expect(store.writes.flat()).toContainEqual(expect.objectContaining({ item: notice }));
  } finally {
    for (const id of ids) await manager.closeAgent(id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("failed startup history closes the session without registering an agent", async () => {
  let closed = false;
  class FailingHistorySession extends TestAgentSession {
    readonly initialTimeline = [
      {
        item: { type: "notification", level: "info", message: "Runtime v2" } as const,
        timestamp: "2026-09-22T00:00:00.000Z",
      },
    ];
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "Partial history" },
      };
      throw new Error("History unavailable");
    }
    override async close() {
      closed = true;
      await super.close();
    }
  }
  const client = new (class extends TestAgentClient {
    override async resumeSession() {
      return new FailingHistorySession({ provider: "codex", cwd: tmpdir() });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  try {
    await expect(
      manager.resumeAgentFromPersistence({
        provider: "codex",
        sessionId: "failed-history",
        metadata: { cwd: tmpdir() },
      }),
    ).rejects.toThrow("History unavailable");
    expect({ agents: manager.listAgents(), closed }).toEqual({ agents: [], closed: true });
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
  }
});

test("usage session is a pure read of the live adapter and disappears on close", async () => {
  const descriptor = {
    provider: "claude",
    model: "opus",
    env: { HOME: "/fixture", CLAUDE_CONFIG_DIR: "/fixture/work" },
    sessionKey: "launch-1",
  };
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        usageSession() {
          return descriptor;
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  expect(manager.usageSession("missing")).toBeNull();
  const agent = await manager.createAgent({ provider: "codex", cwd: tmpdir() }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(manager.usageSession(agent.id)).toBe(descriptor);
    expect(manager.usageSession(agent.id)).toBe(descriptor);
  } finally {
    await manager.closeAgent(agent.id);
  }
  expect(manager.usageSession(agent.id)).toBeNull();
});

test.each(["live", "history"])(
  "agent messages become notification tools during %s ingestion",
  async (path) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-message-provenance-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const item: AgentTimelineItem = {
      type: "user_message",
      text: '<paseo-system version="1" kind="agent-message" source-agent-id="remote::sender" message-id="delivery-1">\nReview &lt;changes&gt; &amp; report back.\n</paseo-system>',
      messageId: "provider-message",
    };
    const codex = fakeCodexEmitting(
      path === "live" ? { turnItems: [item] } : { historyItems: [item] },
    );
    const manager = new AgentManager({ clients: { codex }, registry: storage, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    if (path === "live") await manager.runAgent(agent.id, "start");
    else await manager.hydrateTimelineFromProvider(agent.id, { force: true });
    expect(manager.getTimeline(agent.id)).toContainEqual(
      expect.objectContaining({
        type: "tool_call",
        callId: "paseo-agent-message:delivery-1",
        agentMessage: {
          event: "message",
          sender: { id: "remote::sender" },
          text: "Review <changes> & report back.",
        },
        name: "agent_message",
        status: "completed",
        detail: {
          type: "plain_text",
          icon: "bot",
          text: "Review <changes> & report back.",
        },
      }),
    );
    expect(manager.getTimeline(agent.id).filter((entry) => entry.type === "user_message")).toEqual(
      [],
    );
    expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
  },
);

test.each([false, true])(
  "accepted agent prompt appears once with provider echo=%s",
  async (echo) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-message-acceptance-"));
    const delivery = prepareAgentMessage(
      "Please review",
      { kind: "agent-message", agentId: "remote::sender" },
      "accepted-delivery",
    );
    const codex = fakeCodexEmitting({
      turnItems: echo
        ? [
            {
              type: "user_message",
              text: String(delivery.prompt),
              clientMessageId: delivery.messageId,
              messageId: "native-echo",
            },
          ]
        : [],
    });
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      for await (const _event of manager.streamAgent(agent.id, delivery.prompt, {
        clientMessageId: delivery.messageId,
      })) {
      }
      expect(manager.getTimeline(agent.id).filter((item) => item.type === "tool_call")).toEqual([
        expect.objectContaining({
          callId: "paseo-agent-message:accepted-delivery",
          status: "completed",
        }),
      ]);
      expect(manager.getTimeline(agent.id).filter((item) => item.type === "user_message")).toEqual(
        [],
      );
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a rejected agent prompt never becomes a delivered notification", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-message-rejected-"));
  const delivery = prepareAgentMessage(
    "Please review",
    { kind: "agent-message", agentId: "sender" },
    "rejected",
  );
  class RejectingSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new Error("provider rejected delivery");
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new RejectingSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const run = manager.streamAgent(agent.id, delivery.prompt, {
      clientMessageId: delivery.messageId,
    });
    await expect(run.next()).rejects.toThrow("provider rejected delivery");
    expect(manager.getTimeline(agent.id).filter((item) => item.type === "tool_call")).toEqual([]);
    expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "human envelope examples remain human after echo with correlation=%s",
  async (correlated) => {
    const workdir = mkdtempSync(join(tmpdir(), "human-envelope-example-"));
    const example = formatAgentMessage({
      id: "example",
      source: { kind: "agent-message", agentId: "sender" },
      text: "hello",
    });
    const delivery = prepareAgentMessage(example, undefined, "human-submission");
    const codex = fakeCodexEmitting({
      turnItems: [
        {
          type: "user_message",
          text: String(delivery.prompt),
          messageId: "provider-echo",
          ...(correlated ? { clientMessageId: "human-submission" } : {}),
        },
      ],
    });
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      for await (const _event of manager.streamAgent(agent.id, delivery.prompt, {
        clientMessageId: delivery.messageId,
      })) {
      }
      expect(manager.getTimeline(agent.id)).toEqual([
        {
          type: "user_message",
          text: example,
          clientMessageId: "human-submission",
          messageId: "human-submission",
        },
      ]);
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeInstanceOf(Date);
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test.each([
  {
    event: {
      type: "turn_completed",
      provider: "codex",
      turnId: "hook-turn",
    } satisfies AgentStreamEvent,
    outcome: { kind: "completed" },
  },
  {
    event: {
      type: "turn_failed",
      provider: "codex",
      turnId: "hook-turn",
      error: "Failed",
      code: "test",
    } satisfies AgentStreamEvent,
    outcome: { kind: "failed", error: { message: "Failed", code: "test" } },
  },
  {
    event: {
      type: "turn_canceled",
      provider: "codex",
      turnId: "hook-turn",
      reason: "Stopped",
    } satisfies AgentStreamEvent,
    outcome: { kind: "canceled", reason: "Stopped" },
  },
])(
  "lifecycle hooks receive no conversation for $event.type and stream dispatch never reads timeline items",
  async ({ event: terminalEvent, outcome }) => {
    class CountingTimelineStore extends InMemoryAgentTimelineStore {
      itemReads = 0;
      override getItems(agentId: string): AgentTimelineItem[] {
        this.itemReads += 1;
        return super.getItems(agentId);
      }
    }
    const workdir = mkdtempSync(join(tmpdir(), "agent-hook-payload-"));
    const client = new SessionRecordingAgentClient();
    const timelineStore = new CountingTimelineStore();
    const events: Array<{ name: string; event: unknown }> = [];
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
      timelineStore,
      pluginLifecycle: {
        before: async (_name, request) => request,
        emit: (name, event) => {
          events.push({ name, event });
        },
      },
    });
    onTestFinished(async () => {
      await manager.closeAgent(manager.listAgents()[0]!.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "A long conversation".repeat(10_000),
    });
    expect(manager.getTimeline(agent.id)).toHaveLength(1);
    const readsBeforeDispatch = timelineStore.itemReads;
    const session = client.sessions[0]!;
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "hook-turn" });
    await expect
      .poll(() => events.filter(({ name }) => name === "agent.turn.before").length)
      .toBe(1);
    expect(timelineStore.itemReads).toBe(readsBeforeDispatch);
    session.pushEvent(terminalEvent);
    await expect
      .poll(() => events.filter(({ name }) => name === "agent.turn.after"))
      .toEqual([
        {
          name: "agent.turn.after",
          event: {
            agent: {
              id: agent.id,
              workspaceId: null,
              parentAgentId: null,
              provider: "codex",
              cwd: workdir,
              title: null,
              background: false,
              metadata: {},
            },
            turnId: "hook-turn",
            outcome,
          },
        },
      ]);
    expect(timelineStore.itemReads).toBe(readsBeforeDispatch);
  },
);

test.each(["live", "history", "accepted"] as const)(
  "batched agent entries retain their identities through %s ingestion",
  async (ingestion) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-batch-provenance-"));
    const entries = [
      {
        id: "report",
        source: { kind: "agent-message" as const, agentId: "worker", serverId: "remote-host" },
        text: "Result <ready>",
      },
      {
        id: "finish",
        source: {
          kind: "agent-notification" as const,
          agentId: "worker",
          serverId: "remote-host",
          event: "finished" as const,
        },
        text: "Worker finished",
      },
    ];
    const prompt = entries.map(formatAgentMessage).join("\n\n");
    const item: AgentTimelineItem = {
      type: "user_message",
      text: prompt,
      clientMessageId: "report",
      messageId: "provider-batch",
    };
    const codex = fakeCodexEmitting(
      ingestion === "history" ? { historyItems: [item] } : { turnItems: [item] },
    );
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      if (ingestion === "history")
        await manager.hydrateTimelineFromProvider(agent.id, { force: true });
      else if (ingestion === "accepted") {
        for await (const _event of manager.streamAgent(agent.id, prompt, {
          clientMessageId: "report",
        })) {
        }
      } else await manager.runAgent(agent.id, "start");
      expect(
        manager
          .getTimeline(agent.id)
          .filter((row) => row.type === "tool_call")
          .map((row) => ({ callId: row.callId, agentMessage: row.agentMessage })),
      ).toEqual([
        {
          callId: "paseo-agent-message:report",
          agentMessage: {
            event: "message",
            sender: { id: "worker", serverId: "remote-host" },
            text: "Result <ready>",
          },
        },
        {
          callId: "paseo-agent-message:finish",
          agentMessage: {
            event: "finished",
            sender: { id: "worker", serverId: "remote-host" },
            text: "Worker finished",
          },
        },
      ]);
      expect(manager.getTimeline(agent.id).filter((row) => row.type === "user_message")).toEqual(
        [],
      );
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("the last assistant message is the newest turn's reply, not joined to the previous turn's", async () => {
  const session = new TestAgentSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-last-reply-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const reply = (turnId: string, messageId: string, text: string) =>
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId,
      item: { type: "assistant_message", messageId, text },
    });
  try {
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-1" });
    reply("turn-1", "message-1", "Earlier status, ");
    reply("turn-1", "message-1", "streamed in two chunks.");
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
    await vi.waitFor(async () =>
      expect(await manager.getLastAssistantMessage(agent.id)).toBe(
        "Earlier status, streamed in two chunks.",
      ),
    );

    // A turn the provider starts on its own, such as a background task waking the agent,
    // has no user message between its reply and the previous turn's.
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-2" });
    reply("turn-2", "message-2", "New status.");
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-2" });
    await vi.waitFor(() =>
      expect(manager.getTimeline(agent.id).at(-1)).toMatchObject({ messageId: "message-2" }),
    );
    expect(await manager.getLastAssistantMessage(agent.id)).toBe("New status.");
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  { terminal: "turn_failed", retainedReply: null },
  { terminal: "turn_failed", retainedReply: "Retained current reply" },
  { terminal: "turn_completed", retainedReply: null },
] as const)(
  "finish observation and scoped wait use only the $terminal turn's remaining reply ($retainedReply)",
  async ({ terminal, retainedReply }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-finish-reply-"));
    const session = new TestAgentSession({ provider: "codex", cwd: workdir });
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
    const manager = new AgentManager({ clients: { codex: client }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const signal = new AbortController().signal;
    const initialWait = Promise.withResolvers<void>();
    const observer = createFinishObservation({
      agentManager: manager,
      agentStorage: new AgentStorage(join(workdir, "agents"), logger),
      waitForResume: async () => {},
      messages: () => ({
        enqueue: () => {
          throw new Error("Unexpected enqueue");
        },
        hasPending: () => false,
        close: async () => {},
        waitForDispatch: () => initialWait.promise,
      }),
      hosts: () => {
        throw new Error("Unexpected remote host");
      },
      serverId: "local",
      logger,
    });
    function start(turnId: string) {
      session.pushEvent({ type: "turn_started", provider: "codex", turnId });
    }
    function reply(turnId: string, messageId: string, text: string) {
      session.pushEvent({
        type: "timeline",
        provider: "codex",
        turnId,
        item: { type: "assistant_message", messageId, text },
      });
    }
    function complete(turnId: string) {
      session.pushEvent({ type: "turn_completed", provider: "codex", turnId });
    }

    try {
      start("previous");
      reply("previous", "earlier", "Previous turn's reply");
      complete("previous");
      start("observed");
      await vi.waitFor(() => expect(manager.getAgent(agent.id)?.activeTurnId).toBe("observed"));
      const observation = await observer.open(
        { id: "observe", callerAgentId: "parent", childAgentId: agent.id },
        signal,
      );
      try {
        const remoteWait = manager.waitForAgentEvent(agent.id, {
          completionResponse: true,
          waitForActive: true,
          signal,
        });
        if (terminal === "turn_failed") {
          reply("observed", "removed", "Retracted reply");
          if (retainedReply) reply("observed", "retained", retainedReply);
          session.pushEvent({
            type: "assistant_messages_removed",
            provider: "codex",
            turnId: "observed",
            messageIds: ["removed"],
          });
          session.pushEvent({
            type: "turn_failed",
            provider: "codex",
            turnId: "observed",
            error: "Failed turn",
          });
        } else {
          session.pushEvent({
            type: "turn_failed",
            provider: "codex",
            turnId: "previous",
            error: "Stale error",
          });
          complete("observed");
        }
        start("next");
        reply("next", "newer", "Next turn's reply");
        complete("next");
        await vi.waitFor(async () =>
          expect(await manager.getLastAssistantMessage(agent.id)).toBe("Next turn's reply"),
        );
        initialWait.resolve();
        const status = terminal === "turn_failed" ? "error" : "idle";
        const error = terminal === "turn_failed" ? "Failed turn" : null;
        expect(await remoteWait).toMatchObject({
          status,
          lastMessage: retainedReply,
          completionSnapshot: { lifecycle: status, lastError: error ?? undefined },
        });
        expect(await observation.next()).toMatchObject({
          status,
          lastMessage: retainedReply,
          error,
        });
      } finally {
        initialWait.resolve();
        await observation.close();
      }
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);
test("the last assistant message read from rebuilt history is the newest reply, not joined to the one before it", async () => {
  // Rows replayed from provider history have no turn id. A reply the agent starts on its own,
  // such as Claude waking after a background subagent, follows the previous reply with no user
  // message between them; only their message ids tell them apart.
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-last-reply-"));
  const codex = fakeCodexEmitting({
    historyItems: [
      { type: "user_message", text: "Start a background task.", messageId: "user-1" },
      { type: "assistant_message", text: "Started it, ", messageId: "message-1" },
      { type: "assistant_message", text: "I will report back.", messageId: "message-1" },
      { type: "assistant_message", text: "The task finished.", messageId: "message-2" },
    ],
  });
  const manager = new AgentManager({ clients: { codex }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await manager.hydrateTimelineFromProvider(agent.id, { force: true });

    expect(await manager.getLastAssistantMessage(agent.id)).toBe("The task finished.");
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reads the last durable assistant response without loading a stored-only child", async () => {
  const store = new RecordingTimelineStore();
  await store.appendCommitted("stored-child", {
    type: "assistant_message",
    text: "Partial work saved before restart",
  });
  const manager = new AgentManager({ clients: {}, durableTimelineStore: store, logger });
  expect(manager.getAgent("stored-child")).toBeNull();
  expect(await manager.getLastAssistantMessage("stored-child")).toBe(
    "Partial work saved before restart",
  );
  expect(manager.getAgent("stored-child")).toBeNull();
});

function runtimeCleanup(manager: AgentManager) {
  let now = Date.now();
  let protectedCaller = (_agentId: string) => false;
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    runtimes: () => manager.getRuntimeCleanupCandidates(),
    logger,
    now: () => now,
    isProtected: (agentId) => protectedCaller(agentId),
    schedule: () => () => {},
  });
  onTestFinished(() => cleanup.close());
  return (options: { now: Date; isProtected?: (agentId: string) => boolean }) => {
    now = options.now.getTime();
    protectedCaller = options.isProtected ?? (() => false);
    return cleanup.sweep();
  };
}

function idleCleanupHarness() {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-protection-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const commands: AgentPromptInput[] = [];
  const prompts: AgentPromptInput[] = [];
  const sessions: AgentSession[] = [];
  const probes: Array<(() => Promise<boolean>) | undefined> = [];
  const closeEntered = deferred<void>();
  let closeGate: Promise<void> | undefined;
  let closes = 0;
  const recordPrompts = (session: AgentSession) => {
    const index = sessions.length;
    session.canStopRuntime = async () => probes[index]?.() ?? false;
    session.close = async () => {
      closes++;
      closeEntered.resolve();
      await closeGate;
    };
    sessions.push(session);
    session.tryHandleOutOfBand = (prompt) =>
      prompt === "/maintenance"
        ? {
            run: async () => {
              commands.push(prompt);
            },
          }
        : null;
    const start = session.startTurn.bind(session);
    session.startTurn = (prompt, options) => {
      prompts.push(prompt);
      return start(prompt, options);
    };
    return session;
  };
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const session = await super.resumeSession(handle, config);
      session.describePersistence = () => handle;
      return recordPrompts(session);
    }
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session: AgentSession = await super.createSession(config);
      return recordPrompts(session);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    closeGate = undefined;
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  return {
    commands,
    sweep: runtimeCleanup(manager),
    manager,
    storage,
    sessions,
    probes,
    prompts,
    closeEntered,
    get closes() {
      return closes;
    },
    holdClose: (gate: Promise<void>) => {
      closeGate = gate;
    },
    create: (labels?: Record<string, string>) =>
      manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: "workspace",
        labels,
      }),
    later: (minutes: number) => new Date(Date.now() + minutes * 60_000),
  };
}

test("idle cleanup rechecks new prompt activity after an asynchronous safety probe", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  const entered = deferred<void>();
  const probe = deferred<boolean>();
  h.probes[0] = () => {
    entered.resolve();
    return probe.promise;
  };
  const sweep = h.sweep({ now: h.later(61) });
  await entered.promise;
  await h.manager.runAgent(agent.id, "arrived during safety query");
  probe.resolve(true);
  expect((await sweep).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("idle cleanup retains a parent whose idle managed child owns background work", async () => {
  const h = idleCleanupHarness();
  const parent = await h.create();
  await h.create({ [PARENT_AGENT_ID_LABEL]: parent.id });
  h.probes[0] = async () => true;
  h.probes[1] = async () => false;
  expect((await h.sweep({ now: h.later(61) })).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("idle cleanup rechecks queued deliveries admitted during the safety probe", async () => {
  const h = idleCleanupHarness();
  await h.create();
  let queued = false;
  h.probes[0] = async () => {
    queued = true;
    return true;
  };
  expect((await h.sweep({ now: h.later(61), isProtected: () => queued })).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("a prompt racing idle cleanup waits for close and resumes exactly once", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  h.probes[0] = async () => true;
  const gate = deferred<void>();
  h.holdClose(gate.promise);
  const sweep = h.sweep({ now: h.later(61) });
  await h.closeEntered.promise;
  const run = h.manager.runAgent(agent.id, "arrived while closing");
  gate.resolve();
  expect((await sweep).collected).toHaveLength(1);
  const result = await run;
  expect(result.sessionId).toBe(agent.persistence?.sessionId);
  expect(h.closes).toBe(1);
  expect(h.prompts).toEqual(["arrived while closing"]);
});

test("an out-of-band command racing idle cleanup waits for the resumed runtime", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  h.probes[0] = async () => true;
  const gate = deferred<void>();
  h.holdClose(gate.promise);
  const sweep = h.sweep({ now: h.later(61) });
  await h.closeEntered.promise;
  const command = startAgentRun(h.manager, agent.id, "/maintenance", logger);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const deliveredWhileClosing = [...h.commands];
  gate.resolve();
  await sweep;
  expect(deliveredWhileClosing).toEqual([]);
  expect(await command).toEqual({ disposition: "out_of_band" });
  expect(h.commands).toEqual(["/maintenance"]);
  expect(h.prompts).toEqual([]);
});

describe("agent options", () => {
  class OptionsSession extends TestAgentSession {
    readonly applied: ProviderOptions[] = [];
    rejectWith: Error | null = null;
    /** Holds the next apply only; the one after it is answered at once. */
    applyGate: Promise<void> | null = null;
    /** What the session says it ended up with after the next apply. */
    ended: Record<string, unknown> = {};
    openOptionsPatch: Record<string, unknown> = {};
    runtimeModel: string | null = null;
    /** The model the next apply moves the session to, as a provider's connection option does. */
    movesModelTo: string | null = null;

    async applyOptions(options: ProviderOptions): Promise<Record<string, unknown>> {
      if (this.rejectWith) throw this.rejectWith;
      const gate = this.applyGate;
      this.applyGate = null;
      await gate;
      this.applied.push(options);
      if (this.movesModelTo) this.runtimeModel = this.movesModelTo;
      return this.ended;
    }

    override async getRuntimeInfo() {
      const info = await super.getRuntimeInfo();
      return this.runtimeModel ? { ...info, model: this.runtimeModel } : info;
    }
  }

  class OptionsClient extends TestAgentClient {
    session: OptionsSession | null = null;
    openOptionsPatch: Record<string, unknown> = {};
    runtimeModel: string | null = null;

    // Stands in for the `config.json` provider defaults the registry wrapper merges in.
    effectiveOptions(own: ProviderOptions | undefined): ProviderOptions {
      return { service_tier: "default", ...own };
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new OptionsSession(config);
      this.session.openOptionsPatch = this.openOptionsPatch;
      this.session.runtimeModel = this.runtimeModel;
      return this.session;
    }
  }

  async function createOptionsAgent(
    providerOptions?: ProviderOptions,
    openOptionsPatch: Record<string, unknown> = {},
    opened: { model?: string; runtimeModel?: string } = {},
  ) {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    client.openOptionsPatch = openOptionsPatch;
    client.runtimeModel = opened.runtimeModel ?? null;
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        ...(opened.model ? { model: opened.model } : {}),
        ...(providerOptions ? { providerOptions } : {}),
      },
      undefined,
      { workspaceId: undefined },
    );
    return { manager, client, storage, agentId: agent.id };
  }

  test("config.json defaults show as effective options without entering the agent's own options", async () => {
    const { manager, agentId } = await createOptionsAgent({ web_search: true });

    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ web_search: true });
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default", web_search: true });
    expect(toAgentPayload(agent!).options).toEqual({ service_tier: "default", web_search: true });
  });

  test("a stored legacy Codex record reads its saved Fast speed as the speed its control selects", () => {
    const manager = new AgentManager({ clients: { codex: new OptionsClient() }, logger });
    // Written by a daemon that took `fast_mode`; never reopened since the upgrade.
    const record = parseStoredAgentRecord({
      id: "agent-legacy-fast",
      provider: "codex",
      cwd: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastStatus: "closed",
      config: { featureValues: { fast_mode: true } },
      features: [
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
      ],
      persistence: { provider: "codex", sessionId: "thread-1" },
    });

    const payload = buildStoredAgentPayload(record, ["codex"], (provider, own) =>
      manager.effectiveOptionsFor(provider, own),
    );

    expect(payload.options).toEqual({ service_tier: "fast" });
    expect(payload.features).toEqual([
      expect.objectContaining({ id: "service_tier", value: "fast" }),
    ]);
  });

  test("a stored record with a malformed legacy speed still reads; opening it is what rejects it", () => {
    const manager = new AgentManager({ clients: { codex: new OptionsClient() }, logger });
    // An older daemon accepted any value here; this one rejects it on create and on change.
    const record = parseStoredAgentRecord({
      id: "agent-legacy-malformed",
      provider: "codex",
      cwd: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastStatus: "closed",
      config: { providerOptions: { fast_mode: "false" } },
      persistence: { provider: "codex", sessionId: "thread-2" },
    });

    const payload = buildStoredAgentPayload(record, ["codex"], (provider, own) =>
      manager.effectiveOptionsFor(provider, own),
    );

    expect(payload.options).toEqual({ service_tier: "default", fast_mode: "false" });
  });

  test("setAgentOptions hands the provider only the keys the patch sets", async () => {
    const { manager, client, storage, agentId } = await createOptionsAgent({ web_search: true });

    await manager.setAgentOptions(agentId, { service_tier: "fast" });

    expect(client.session?.applied).toEqual([{ service_tier: "fast" }]);
    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ web_search: true, service_tier: "fast" });
    expect(agent?.effectiveOptions).toEqual({ service_tier: "fast", web_search: true });
    await manager.flush();
    expect((await storage.get(agentId))?.config?.providerOptions).toEqual({
      web_search: true,
      service_tier: "fast",
    });
  });

  test("an option that moves the agent to another model reopens on that model", async () => {
    const { manager, client, storage, agentId } = await createOptionsAgent(
      undefined,
      {},
      { model: "first-connection-model" },
    );
    client.session!.movesModelTo = "second-connection-model";

    await manager.setAgentOptions(agentId, { web_search: true });

    expect(manager.getAgent(agentId)?.config.model).toBe("second-connection-model");
    await manager.flush();
    expect((await storage.get(agentId))?.config?.model).toBe("second-connection-model");
  });

  test("an option that leaves the model alone keeps the model the user chose", async () => {
    const { manager, agentId } = await createOptionsAgent(
      undefined,
      {},
      { model: "alias", runtimeModel: "canonical" },
    );

    await manager.setAgentOptions(agentId, { web_search: true });

    expect(manager.getAgent(agentId)?.config.model).toBe("alias");
  });

  test("a patch key is resolved against the configured defaults, merging nested objects", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const client = new OptionsClient();
    client.effectiveOptions = (own) =>
      mergeProviderOptions({ sandbox: { enabled: true, failIfUnavailable: true } }, own) ?? {};
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    await manager.setAgentOptions(agent.id, {
      sandbox: { network: { allowedDomains: ["a.test"] } },
    });

    expect(client.session?.applied).toEqual([
      {
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          network: { allowedDomains: ["a.test"] },
        },
      },
    ]);
    expect(manager.getAgent(agent.id)?.config.providerOptions).toEqual({
      sandbox: { network: { allowedDomains: ["a.test"] } },
    });
    // The snapshot shows what the provider was given, defaults included, and keeps showing it.
    await manager.markAgentUnread(agent.id);
    expect(manager.getAgent(agent.id)?.effectiveOptions).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        network: { allowedDomains: ["a.test"] },
      },
    });
  });

  test("setAgentOptions sends a removal to the provider like any change, as the default it falls back to", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ service_tier: "fast" });

    await manager.setAgentOptions(agentId, { service_tier: null });

    expect(client.session?.applied).toEqual([{ service_tier: "default" }]);
    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toBeUndefined();
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default" });
  });

  test("a removal with no default is sent as null", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: true });

    await manager.setAgentOptions(agentId, { web_search: null });

    expect(client.session?.applied).toEqual([{ web_search: null }]);
    expect(manager.getAgent(agentId)?.config.providerOptions).toBeUndefined();
  });

  test("a value the provider kept through a removal is stored", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: true });
    client.session!.ended = { web_search: true };

    await manager.setAgentOptions(agentId, { web_search: null });

    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ web_search: true });
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default", web_search: true });
  });

  test("what the provider ended up with is stored together with the patch", async () => {
    const { manager, client, agentId } = await createOptionsAgent();
    client.session!.ended = { service_tier: "slow" };

    await manager.setAgentOptions(agentId, { service_tier: "fast", plan_mode: true });

    expect(manager.getAgent(agentId)?.config.providerOptions).toEqual({
      service_tier: "slow",
      plan_mode: true,
    });
  });

  test("the difference a session opened with is stored before the agent is published", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const client = new OptionsClient();
    client.openOptionsPatch = { service_tier: "slow", web_search: null };
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });
    const published: Array<ProviderOptions | undefined> = [];
    manager.subscribe((event) => {
      if (event.type === "agent_state") published.push(event.agent.config.providerOptions);
    });

    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: true } },
      undefined,
      { workspaceId: undefined },
    );

    expect(agent.config.providerOptions).toEqual({ service_tier: "slow" });
    expect(published.length).toBeGreaterThan(0);
    expect(published.every((options) => options?.service_tier === "slow")).toBe(true);
  });

  test("a default edited while the session is opening does not change the opening snapshot", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const client = new OptionsClient();
    let tier = "default";
    client.effectiveOptions = (own) => ({ service_tier: tier, ...own });
    const open = client.createSession.bind(client);
    client.createSession = async (config) => {
      const session = await open(config);
      // The user edits the default in config.json after the provider has launched.
      tier = "fast";
      return session;
    };
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });

    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    expect(agent.effectiveOptions).toEqual({ service_tier: "default" });
  });

  test("an option the session dropped when opening does not come back from a configured default", async () => {
    const { manager, agentId } = await createOptionsAgent(undefined, { service_tier: null });

    const agent = manager.getAgent(agentId);
    expect(agent?.effectiveOptions).toEqual({});
    await manager.markAgentUnread(agentId);
    expect(toAgentPayload(manager.getAgent(agentId)!).options).toEqual({});
  });

  test("an option without a control is settable through the patch and readable in the snapshot", async () => {
    const { manager, client, storage, agentId } = await createOptionsAgent();

    await manager.setAgentOptions(agentId, { sandbox_mode: "read-only" });

    expect(client.session?.applied).toEqual([{ sandbox_mode: "read-only" }]);
    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ sandbox_mode: "read-only" });
    expect(toAgentPayload(agent!).options).toEqual({
      service_tier: "default",
      sandbox_mode: "read-only",
    });
    await manager.flush();
    expect((await storage.get(agentId))?.config?.providerOptions).toEqual({
      sandbox_mode: "read-only",
    });
  });

  test("overlapping patches reach the provider one after the other, and both land", async () => {
    const { manager, client, agentId } = await createOptionsAgent();
    let release!: () => void;
    client.session!.applyGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const slow = manager.setAgentOptions(agentId, { sandbox_mode: "read-only" });
    const next = manager.setAgentOptions(agentId, { web_search: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    // The second patch waits for the first to be answered: the provider never sees two at once.
    expect(client.session?.applied).toEqual([]);
    release();
    await Promise.all([slow, next]);

    expect(client.session?.applied).toEqual([{ sandbox_mode: "read-only" }, { web_search: true }]);
    expect(manager.getAgent(agentId)?.config.providerOptions).toEqual({
      sandbox_mode: "read-only",
      web_search: true,
    });
  });

  test("a stored agent that is not loaded still reports its effective options", async () => {
    const { manager, agentId } = await createOptionsAgent({ web_search: true });
    await manager.closeAgent(agentId);
    const states: ManagedAgent[] = [];
    manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.id === agentId) states.push(event.agent);
      },
      { replayState: false },
    );

    await manager.markAgentUnread(agentId);

    expect(states.at(-1)?.effectiveOptions).toEqual({ service_tier: "default", web_search: true });
  });

  test("editing a provider default does not change the options of a loaded agent", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: true });
    expect(manager.getAgent(agentId)?.effectiveOptions).toEqual({
      service_tier: "default",
      web_search: true,
    });

    // The user edits the default in config.json while the agent is running.
    client.effectiveOptions = (own) => ({ service_tier: "fast", ...own });
    await manager.markAgentUnread(agentId);

    const agent = manager.getAgent(agentId);
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default", web_search: true });
    expect(toAgentPayload(agent!).options).toEqual({ service_tier: "default", web_search: true });
  });

  test("a provider that rejects an option leaves the stored options unchanged", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: false });
    client.session!.rejectWith = new Error("fast mode unavailable");

    await expect(manager.setAgentOptions(agentId, { web_search: true })).rejects.toThrow(
      "fast mode unavailable",
    );

    expect(manager.getAgent(agentId)?.config.providerOptions).toEqual({ web_search: false });
  });

  test("a provider whose session cannot apply options rejects a patch and stores nothing", async () => {
    // Like a provider with no live option support: the session has no `applyOptions`.
    class NoOptionsSession extends TestAgentSession {
      constructor(config: AgentSessionConfig) {
        super(config);
        Object.defineProperty(this, "applyOptions", { value: undefined });
      }
    }
    class NoOptionsClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        return new NoOptionsSession(config);
      }
    }
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-no-options-"));
    const manager = new AgentManager({
      clients: { codex: new NoOptionsClient() },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: false } },
      undefined,
      { workspaceId: undefined },
    );

    await expect(manager.setAgentOptions(agent.id, { web_search: true })).rejects.toThrow(
      /web_search.*cannot change on a running session/,
    );

    expect(manager.getAgent(agent.id)?.config.providerOptions).toEqual({ web_search: false });
  });

  test("agent.create.before hook featureValues fold into providerOptions", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      pluginLifecycle: {
        emit: () => {},
        before: async (_name, request) => ({
          ...request,
          config: { ...request.config, featureValues: { web_search: true } },
        }),
      },
    });

    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    expect(manager.getAgent(created.id)?.config.providerOptions).toEqual({ web_search: true });
    expect(manager.getAgent(created.id)?.config).not.toHaveProperty("featureValues");
  });

  test("agent.create.before hook featureValues edit overrides an option the create already set", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      pluginLifecycle: {
        emit: () => {},
        // A plugin written against the previous SDK: flips one value, leaves the rest.
        before: async (name, request) =>
          name === "agent.create.before"
            ? {
                ...request,
                config: {
                  ...request.config,
                  featureValues: { ...request.config.featureValues, web_search: true },
                },
              }
            : request,
      },
    });

    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: false, plan_mode: true } },
      undefined,
      { workspaceId: undefined },
    );

    expect(manager.getAgent(created.id)?.config.providerOptions).toEqual({
      web_search: true,
      plan_mode: true,
    });
  });

  test("agent.create.before hook leaving featureValues untouched keeps providerOptions edits", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      pluginLifecycle: {
        emit: () => {},
        before: async (name, request) =>
          name === "agent.create.before"
            ? {
                ...request,
                config: {
                  ...request.config,
                  providerOptions: { ...request.config.providerOptions, plan_mode: false },
                },
              }
            : request,
      },
    });

    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: false, plan_mode: true } },
      undefined,
      { workspaceId: undefined },
    );

    expect(manager.getAgent(created.id)?.config.providerOptions).toEqual({
      web_search: false,
      plan_mode: false,
    });
  });

  describe.each([
    {
      name: "deletes a key",
      edit: (values: Record<string, unknown> | undefined) => {
        const { web_search: _removed, ...rest } = values ?? {};
        return { featureValues: rest };
      },
      expected: { plan_mode: true },
    },
    {
      name: "empties featureValues",
      edit: () => ({ featureValues: {} }),
      expected: {},
    },
    {
      name: "drops featureValues",
      edit: () => ({ featureValues: undefined }),
      expected: {},
    },
  ])("agent.create.before hook that $name", ({ edit, expected }) => {
    test("removes those options from the new agent", async () => {
      const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
      const manager = new AgentManager({
        clients: { codex: new OptionsClient() },
        registry: new AgentStorage(join(workdir, "agents"), logger),
        logger,
        pluginLifecycle: {
          emit: () => {},
          before: async (name, request) =>
            name === "agent.create.before"
              ? {
                  ...request,
                  config: { ...request.config, ...edit(request.config.featureValues) },
                }
              : request,
        },
      });

      const created = await manager.createAgent(
        { provider: "codex", cwd: workdir, providerOptions: { web_search: true, plan_mode: true } },
        undefined,
        { workspaceId: undefined },
      );

      expect(manager.getAgent(created.id)?.config.providerOptions).toEqual(expected);
    });
  });
});

test("folds provider background work and clears it when the agent closes", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-background-work-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000201",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: snapshot.id, replayState: false });

  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "bash-1", kind: "shell", description: "sleep 20" }],
  });

  await vi.waitFor(() =>
    expect(manager.listAgentBackgroundWork(snapshot.id)).toEqual([
      { id: "bash-1", kind: "shell", description: "sleep 20", startedAt: expect.any(String) },
    ]),
  );
  expect(events).toContainEqual({
    type: "background_work",
    agentId: snapshot.id,
    items: [expect.objectContaining({ id: "bash-1" })],
  });
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
  expect(manager.getAgentBackgroundWorkSummary(snapshot.id)).toEqual({ count: 1 });
  expect(
    events.some((event) => event.type === "agent_stream" && event.event.type === "background_work"),
  ).toBe(false);

  await manager.closeAgent(snapshot.id);

  expect(events).toContainEqual({ type: "background_work", agentId: snapshot.id, items: [] });
  expect(manager.getAgentBackgroundWorkSummary(snapshot.id)).toBeUndefined();
});

test("does not deliver an internal agent's background work to global subscribers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-background-work-internal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000202",
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { replayState: false });
  const agent = await manager.createAgent(
    { provider: "codex", cwd: workdir, internal: true },
    undefined,
    { workspaceId: undefined },
  );
  const agentEvents: AgentManagerEvent[] = [];
  manager.subscribe((event) => agentEvents.push(event), {
    agentId: agent.id,
    replayState: false,
  });

  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "bash-1", kind: "shell", description: null }],
  });
  // The per-agent subscriber proves the event was emitted before the global one is checked.
  await vi.waitFor(() =>
    expect(agentEvents).toContainEqual(
      expect.objectContaining({ type: "background_work", agentId: agent.id }),
    ),
  );

  expect(events.some((event) => event.type === "background_work")).toBe(false);
  await expect(
    manager.stopAgentBackgroundWork({ agentId: agent.id, itemId: "bash-1", stopToken: "token" }),
  ).rejects.toThrow("Unknown agent");
});

test("stops only a currently owned public background item with its current token", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-background-stop-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const stopped: string[] = [];
  let activeSession: TestAgentSession | null = null;
  class StoppableSession extends TestAgentSession {
    async stopBackgroundWork(id: string) {
      stopped.push(id);
    }
  }
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new StoppableSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000204",
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [
      { id: "one", kind: "shell", description: null, canStop: true },
      { id: "two", kind: "other", description: null },
    ],
  });
  await vi.waitFor(() => expect(manager.listAgentBackgroundWork(agent.id)).toHaveLength(2));
  const [one] = manager.listAgentBackgroundWork(agent.id);
  await expect(
    manager.stopAgentBackgroundWork({ agentId: agent.id, itemId: "one", stopToken: "stale-token" }),
  ).rejects.toThrow();
  await expect(
    manager.stopAgentBackgroundWork({
      agentId: agent.id,
      itemId: "two",
      stopToken: one.stopToken!,
    }),
  ).rejects.toThrow();
  await manager.stopAgentBackgroundWork({
    agentId: agent.id,
    itemId: "one",
    stopToken: one.stopToken!,
  });
  expect(stopped).toEqual(["one"]);
  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "one", kind: "shell", description: null }],
  });
  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "one", kind: "shell", description: null, canStop: true }],
  });
  await expect(
    manager.stopAgentBackgroundWork({
      agentId: agent.id,
      itemId: "one",
      stopToken: one.stopToken!,
    }),
  ).rejects.toThrow();
  expect(stopped).toEqual(["one"]);
  await manager.closeAgent(agent.id);
});

test("lists and stops heartbeat background work across provider session closure", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-background-heartbeat-"));
  const stopped: string[] = [];
  let activeSession: TestAgentSession | undefined;
  class StoppableSession extends TestAgentSession {
    async stopBackgroundWork(id: string) {
      stopped.push(id);
    }
  }
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new StoppableSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });
  const heartbeatKey = { agentId: agent.id, namespace: "heartbeat", id: "schedule-1" } as const;
  const heartbeat = {
    ...heartbeatKey,
    kind: "heartbeat",
    countsAsRunning: false,
    description: "Check build",
    startedAt: "2026-10-06T10:00:00.000Z",
    stop: async () => {
      stopped.push("schedule-1");
      manager.removeDaemonBackgroundWork(heartbeatKey);
    },
  };
  try {
    manager.setDaemonBackgroundWork(heartbeat);
    const [item] = manager.listAgentBackgroundWork(agent.id);
    expect(item).toMatchObject({
      kind: "heartbeat",
      description: "Check build",
      startedAt: heartbeat.startedAt,
      canStop: true,
      stopToken: expect.any(String),
    });
    manager.setDaemonBackgroundWork({ ...heartbeat, description: "Check CI" });
    const renamed = { ...item, description: "Check CI" };

    activeSession?.pushEvent({
      type: "background_work",
      provider: "codex",
      items: [{ id: item.id, kind: "shell", description: null, canStop: true }],
    });
    await vi.waitFor(() =>
      expect(manager.getAgentBackgroundWorkSummary(agent.id)).toEqual({
        count: 2,
        runningCount: 1,
      }),
    );
    const providerItem = manager
      .listAgentBackgroundWork(agent.id)
      .find((row) => row.kind === "shell")!;
    expect(providerItem.id).not.toBe(item.id);
    expect(events).toContainEqual({
      type: "background_work",
      agentId: agent.id,
      items: expect.arrayContaining([providerItem, renamed]),
    });
    await manager.stopAgentBackgroundWork({
      agentId: agent.id,
      itemId: providerItem.id,
      stopToken: providerItem.stopToken!,
    });
    expect(stopped).toEqual([item.id]);

    const eventsBeforeClose = events.length;
    await manager.closeAgent(agent.id);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect(manager.listAgentBackgroundWork(agent.id)).toEqual([renamed]);
    expect(manager.getAgentBackgroundWorkSummary(agent.id)).toEqual({ count: 1, runningCount: 0 });
    expect(events.slice(eventsBeforeClose)).toContainEqual({
      type: "background_work",
      agentId: agent.id,
      items: [renamed],
    });

    const stop = { agentId: agent.id, itemId: item.id, stopToken: item.stopToken! };
    await expect(manager.stopAgentBackgroundWork(stop)).rejects.toThrow();
    await expect(
      manager.stopAgentBackgroundWork({
        ...stop,
        stopToken: providerItem.stopToken!,
        canManageAutomation: true,
      }),
    ).rejects.toThrow();
    expect(stopped).toEqual([item.id]);
    await manager.stopAgentBackgroundWork({ ...stop, canManageAutomation: true });
    expect(stopped).toEqual([item.id, "schedule-1"]);
    expect(manager.getAgentBackgroundWorkSummary(agent.id)).toBeUndefined();
    expect(events.at(-1)).toEqual({ type: "background_work", agentId: agent.id, items: [] });

    manager.setDaemonBackgroundWork(heartbeat);
    await expect(
      manager.stopAgentBackgroundWork({ ...stop, canManageAutomation: true }),
    ).rejects.toThrow();
    expect(manager.listAgentBackgroundWork(agent.id)[0].stopToken).not.toBe(item.stopToken);
  } finally {
    if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("turns keep distinct identities across an idle runtime collection and resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-identity-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const collect = runtimeCleanup(manager);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const consume = async (prompt: string, clientMessageId: string) => {
      for await (const _event of manager.streamAgent(agent.id, prompt, { clientMessageId })) {
      }
    };
    await consume("first", "first");
    const later = new Date(Date.now() + 61 * 60_000);
    expect((await collect({ now: later })).collected).toHaveLength(1);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    await consume("second", "second");
    const rows = manager.fetchTimeline(agent.id, { limit: 0 }).rows;
    const userTurnIds = rows
      .filter((row) => row.item.type === "user_message")
      .map((row) => row.turnId);
    expect(userTurnIds).toHaveLength(2);
    expect(new Set(userTurnIds).size).toBe(2);
  } finally {
    await manager.closeAgent(manager.listAgents()[0]?.id ?? "missing").catch(() => undefined);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("workspace archive preserves a loaded history agent stamp and stamps cascaded children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "workspace-stamp-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const parent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: "workspace",
    });
    const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      workspaceId: undefined,
    });
    // Archive stamps are taken when the archive happens, so they follow the agents' activity.
    const stamp = new Date(Date.now() + 60_000).toISOString();
    const laterStamp = new Date(Date.now() + 120_000).toISOString();
    await manager.archiveAgent(parent.id, stamp);
    expect((await storage.get(parent.id))?.archivedAt).toBe(stamp);
    expect((await storage.get(child.id))?.archivedAt).toBe(stamp);
    await ensureAgentLoaded(parent.id, { agentManager: manager, agentStorage: storage, logger });
    await manager.archiveAgent(parent.id, laterStamp);
    expect((await storage.get(parent.id))?.archivedAt).toBe(stamp);
    expect((await storage.get(parent.id))?.updatedAt).toBe(laterStamp);
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle cleanup gives a newly restored runtime a fresh idle window while keeping historical updatedAt", async () => {
  const h = idleCleanupHarness();
  const created = await h.create();
  h.probes[0] = async () => true;
  h.probes[1] = async () => true;
  await h.manager.closeAgent(created.id);
  await h.storage.flush();
  const historicalUpdatedAt = new Date(Date.now() - 180 * 60_000);
  const existingRecord = await h.storage.get(created.id);
  expect(existingRecord).not.toBeNull();
  const staleRecord: StoredAgentRecord = {
    ...existingRecord!,
    updatedAt: historicalUpdatedAt.toISOString(),
    lastActivityAt: historicalUpdatedAt.toISOString(),
  };
  await h.storage.upsert(staleRecord);
  await h.storage.flush();

  const closesBeforeRestore = h.closes;
  const restored = await h.manager.resumeAgentFromPersistence(
    created.persistence!,
    { cwd: created.cwd },
    created.id,
    { updatedAt: historicalUpdatedAt },
  );
  expect(restored.updatedAt.getTime()).toBe(historicalUpdatedAt.getTime());

  // Sweeping 1 minute after restoring an old agent must NOT immediately kill the newly opened runtime.
  expect((await h.sweep({ now: h.later(1) })).collected).toEqual([]);
  expect(h.closes).toBe(closesBeforeRestore);

  // Sweeping 61 minutes after restoration collects the runtime as expected.
  expect((await h.sweep({ now: h.later(61) })).collected).toHaveLength(1);
  expect(h.closes).toBe(closesBeforeRestore + 1);
});

test.each([
  ["supported", "turn_completed"],
  ["supported", "turn_canceled"],
  ["supported", "turn_failed"],
  ["unsupported", "turn_completed"],
  ["unsupported", "turn_canceled"],
  ["unsupported", "turn_failed"],
] as const)(
  "queued delivery after %s provider %s never steers or interrupts",
  async (support, ending) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-queued-terminal-"));
    const session =
      support === "supported"
        ? new SteeringTestSession({ provider: "codex", cwd: workdir })
        : new UnsupportedSteeringSession({ provider: "codex", cwd: workdir });
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
    const manager = new AgentManager({ clients: { codex: client }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    let tick = () => {};
    const delivery = createAgentMessageDelivery({
      isRunning: (id) => manager.hasInFlightRun(id),
      subscribe: (notify) =>
        manager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      schedule: (_delay, callback) => {
        tick = callback;
        return () => {};
      },
      dispatch: async (request) =>
        (
          await startAgentRun(manager, agent.id, request.prompt, logger, {
            idleOnly: request.idleOnly,
            replaceRunning: true,
            activeTurnBehavior: request.activeTurnBehavior,
          })
        ).disposition,
      onError: (error) => {
        throw error;
      },
    });
    const providerStarted = new Promise<void>((resolve) => {
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "turn_started") {
          unsubscribe();
          resolve();
        }
      });
    });
    try {
      await startAgentRun(manager, agent.id, "original", logger);
      await manager.waitForAgentRunStart(agent.id);
      const receipt = delivery.enqueue({
        recipientId: agent.id,
        prompt: "queued",
        source: { kind: "agent-message", agentId: "child" },
      });
      tick();
      expect(session.startCount).toBe(1);
      expect(session.interruptCount).toBe(0);
      const turnId = support === "supported" ? "active-turn-1" : "unsupported-turn-1";
      await providerStarted;
      session.pushEvent({
        type: ending,
        provider: "codex",
        turnId,
        ...(ending === "turn_failed" ? { error: "test failure" } : {}),
      } as AgentStreamEvent);
      await receipt.dispatched;
      await manager.waitForAgentRunStart(agent.id);
      expect(session.startCount).toBe(2);
      expect(session.interruptCount).toBe(0);
    } finally {
      await delivery.close();
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test.each(["turn_completed", "turn_failed", "turn_canceled"] as const)(
  "an autonomous %s publishes readiness after settling its run",
  async (ending) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-autonomous-delivery-"));
    const session = new SteeringTestSession({ provider: "codex", cwd: workdir });
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
    const manager = new AgentManager({ clients: { codex: client }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    let tick = () => {};
    const settledStates: boolean[] = [];
    const delivery = createAgentMessageDelivery({
      isRunning: (id) => manager.hasInFlightRun(id),
      subscribe: (notify) =>
        manager.subscribe(
          (event) => {
            if (event.type !== "agent_state") return;
            if (event.agent.lifecycle !== "running")
              settledStates.push(manager.hasInFlightRun(agent.id));
            notify(event.agent.id);
          },
          { agentId: agent.id, replayState: false },
        ),
      schedule: (_delay, callback) => {
        tick = callback;
        return () => {};
      },
      dispatch: async (request) =>
        (
          await startAgentRun(manager, agent.id, request.prompt, logger, {
            idleOnly: request.idleOnly,
          })
        ).disposition,
      onError: (error) => {
        throw error;
      },
    });
    try {
      session.pushEvent({ type: "turn_started", provider: "codex", turnId: "autonomous" });
      await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(true));
      delivery.enqueue({
        recipientId: agent.id,
        prompt: "queued report",
        source: { kind: "agent-message", agentId: "child" },
      });
      tick();
      expect(session.startCount).toBe(0);
      session.pushEvent({
        type: ending,
        provider: "codex",
        turnId: "autonomous",
        ...(ending === "turn_failed" ? { error: "test failure" } : {}),
      } as AgentStreamEvent);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settledStates).toEqual([false]);
      expect(session.startCount).toBe(1);
    } finally {
      await delivery.close();
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("shutdown steering checks authorization and queue ownership at the provider boundary", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-shutdown-steering-"));
  const session = new SteeringTestSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const send = {
    agentManager: manager,
    agentStorage: storage,
    agentId: agent.id,
    prompt: "queued follow-up",
    activeTurnBehavior: "steer" as const,
    idleOnly: true,
    canSteerDuringDrain: () => true,
    logger,
  };
  try {
    const original = await startAgentRun(manager, agent.id, "original", logger);
    await dispatchStarted(original);
    const validationStarted = Promise.withResolvers<void>();
    const validation = Promise.withResolvers<void>();
    const rejected = expect(
      sendPreparedPromptToAgent({
        ...send,
        validateDispatch: () => {
          validationStarted.resolve();
          return validation.promise;
        },
      }),
    ).rejects.toThrow("no longer the direct parent");
    await validationStarted.promise;
    expect(session.steerCount).toBe(0);
    validation.reject(new Error("no longer the direct parent"));
    await rejected;
    await expect(sendPreparedPromptToAgent({ ...send, admit: () => false })).rejects.toThrow(
      "withdrawn",
    );
    expect(session.steerCount).toBe(0);

    session.steerResult = "unavailable";
    await expect(sendPreparedPromptToAgent(send)).rejects.toBeInstanceOf(AgentTurnBusyError);
    expect(session.steerCount).toBe(1);
    expect(session.interruptCount).toBe(0);
    expect(session.startPrompts).toEqual(["original"]);
    expect(manager.hasInFlightRun(agent.id)).toBe(true);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an idle-only prompt waits for idle and checks admission before handoff", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-queued-mode-"));
  class ModeSession extends SteeringTestSession {
    mode = "plan";
    applied: string[] = [];
    startedModes: string[] = [];
    override async setMode(mode?: string) {
      if (!mode) throw new Error("Mode required");
      this.mode = mode;
      this.applied.push(mode);
    }
    override async getCurrentMode() {
      return this.mode;
    }
    override async startTurn(prompt: AgentPromptInput) {
      this.startedModes.push(this.mode);
      return super.startTurn(prompt);
    }
  }
  const session = new ModeSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  await manager.setAgentMode(agent.id, "plan");
  session.applied.length = 0;
  const providerStarted = new Promise<void>((resolve) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_started") {
        unsubscribe();
        resolve();
      }
    });
  });
  const startOther = async () => {
    await startAgentRun(manager, agent.id, "other turn", logger);
    await manager.waitForAgentRunStart(agent.id);
  };
  try {
    await startOther();
    await expect(
      sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: agent.id,
        prompt: "queued follow-up",
        sessionMode: "full-access",
        idleOnly: true,
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentTurnBusyError);
    expect(session.mode).toBe("plan");
    expect(session.applied).toEqual([]);
    expect(session.startedModes).toEqual(["plan"]);
    await providerStarted;
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));

    let queued = true;
    const withdrawn = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "withdrawn follow-up",
      idleOnly: true,
      admit: () => queued,
      onDispatch: () => {
        queued = false;
      },
      logger,
    });
    await expect(dispatchStarted(withdrawn)).rejects.toThrow("canceled before its turn started");
    expect(session.startPrompts).toEqual(["other turn"]);
    expect(manager.hasInFlightRun(agent.id)).toBe(false);

    await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "queued follow-up",
      sessionMode: "full-access",
      idleOnly: true,
      logger,
    });
    await manager.waitForAgentRunStart(agent.id);
    expect(session.mode).toBe("full-access");
    expect(session.applied).toEqual(["full-access"]);
    expect(session.startedModes).toEqual(["plan", "full-access"]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("plugin instructions are recomputed for each launch without changing saved config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-plugin-prompt-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new TestAgentClient();
  let additions = ["Plugin one", "Plugin two"];
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    appendSystemPrompt: "Daemon",
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) =>
        name === "agent.open.before" ? { ...request, appendSystemPrompt: additions } : request,
    },
  });
  const snapshot = await manager.createAgent(
    { provider: "codex", cwd: workdir, systemPrompt: "Saved" },
    undefined,
    { workspaceId: undefined },
  );
  expect(client.createdConfigs[0]).toMatchObject({
    systemPrompt: "Saved",
    daemonAppendSystemPrompt: "Daemon",
    pluginAppendSystemPrompt: ["Plugin one", "Plugin two"],
  });
  expect(snapshot.config.systemPrompt).toBe("Saved");
  expect((await storage.get(snapshot.id))?.config?.systemPrompt).toBe("Saved");
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "prompt-session",
    metadata: { provider: "codex", cwd: workdir, systemPrompt: "Saved" },
  };
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(
    handle,
    { cwd: workdir, systemPrompt: "Saved" },
    snapshot.id,
  );
  expect(client.resumeOverrides.at(-1)?.pluginAppendSystemPrompt).toEqual([
    "Plugin one",
    "Plugin two",
  ]);
  additions = ["Changed"];
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(
    handle,
    { cwd: workdir, systemPrompt: "Saved" },
    snapshot.id,
  );
  expect(client.resumeOverrides.at(-1)?.pluginAppendSystemPrompt).toEqual(["Changed"]);
  additions = ["Refreshed"];
  await manager.reloadAgentSession(snapshot.id);
  expect(client.resumeOverrides.at(-1)?.pluginAppendSystemPrompt).toEqual(["Refreshed"]);
  additions = [];
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(
    handle,
    { cwd: workdir, systemPrompt: "Saved" },
    snapshot.id,
  );
  expect(client.resumeOverrides.at(-1)?.systemPrompt).toBe("Saved");
  expect(client.resumeOverrides.at(-1)?.daemonAppendSystemPrompt).toBe("Daemon");
  expect((await storage.get(snapshot.id))?.config?.systemPrompt).toBe("Saved");
});

function dispatchStarted(dispatch: Awaited<ReturnType<typeof startAgentRun>>): Promise<void> {
  if (dispatch.disposition !== "turn_started") {
    throw new Error(`Expected a started turn, got ${dispatch.disposition}`);
  }
  void dispatch.started.catch(() => undefined);
  return dispatch.started;
}

test.each([
  "accepted",
  "unknown",
  "manual",
  "manual-race",
  "archive-race",
  "override",
  "new-host",
  "reconfigured",
  "rejected",
  "model-round-trip",
  "reset-closed",
  "reset-live",
] as const)(
  "workspace limit recovery survives restart and settles a %s dispatch once",
  async (outcome) => {
    const { WorkspaceDeferral } = await import("../workspace-deferral/deferral.js");
    const { AgentLimitRecovery } = await import("../schedule/agent-limit-recovery.js");
    const { MessageReceipts } = await import("../message-receipts/index.js");
    const { isWorkspaceArchivePending, trackExternalWorkspaceArchive } =
      await import("../session.js");
    const cwd = mkdtempSync(join(tmpdir(), "paseo-limit-recovery-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    const workspaceId = "work-original";
    const sessionId = "persisted-original-session";
    const originalTurnId = "limited-turn";
    let now = Date.now();
    let generation = 0;
    const resetsAt = new Date(now + 60_000).toISOString();
    const received: AgentPromptInput[] = [];
    const resumeHandles: string[] = [];
    const continuationAtHandoff = deferred<void>();
    const releaseHandoff = deferred<void>();

    class LimitedSession extends TestAgentSession {
      private count = 0;
      override readonly capabilities = { ...TEST_CAPABILITIES, defersPromptHandoff: true };
      override describePersistence() {
        return { provider: "codex", sessionId };
      }
      override async getRuntimeInfo() {
        const model = generation && outcome === "reconfigured" ? "gpt-5.4-mini" : "gpt-5.4";
        return { provider: this.provider, sessionId, model, modeId: null };
      }
      override async startTurn(prompt?: AgentPromptInput, options?: AgentRunOptions) {
        if (
          ["manual-race", "archive-race"].includes(outcome) &&
          prompt === "Continue from where you left off."
        ) {
          continuationAtHandoff.resolve();
          await releaseHandoff.promise;
        }
        await options?.beforeProviderDispatch?.();
        if (prompt !== undefined) received.push(prompt);
        if (prompt === "Continue from where you left off." && outcome === "unknown") {
          throw new Error("Provider connection broke after the request could have been received");
        }
        if (prompt === "Continue from where you left off." && outcome === "rejected") {
          throw new AgentTurnStartRejectedError("The provider conclusively refused the request");
        }
        const turnId = prompt === "Initial task" ? originalTurnId : `later-${++this.count}`;
        setTimeout(() => {
          this.pushEvent(
            turnId === originalTurnId
              ? {
                  type: "turn_failed",
                  turnId,
                  provider: "codex",
                  error: "The provider stopped this conversation until quota resets.",
                  conversationLimit: {
                    limitId: "conversation",
                    resetsAt,
                    providerTurnId: originalTurnId,
                    model: "gpt-5.4",
                  },
                }
              : { type: "turn_completed", turnId, provider: "codex" },
          );
        }, 0);
        return { turnId };
      }
    }
    const openClient = () => {
      const client = new TestAgentClient();
      const session = new LimitedSession({ cwd, provider: "codex" });
      vi.spyOn(client, "createSession").mockResolvedValue(session);
      vi.spyOn(client, "resumeSession").mockImplementation(async (handle) => {
        resumeHandles.push(handle.sessionId);
        return session;
      });
      return client;
    };

    const workspacePath = join(cwd, "workspaces.json");
    const workspaces = new FileBackedWorkspaceRegistry(workspacePath, logger);
    for (const id of [workspaceId, "same-path-sibling"]) {
      await workspaces.upsert(
        createPersistedWorkspaceRecord({
          workspaceId: id,
          projectId: "project",
          cwd,
          kind: "directory",
          displayName: id,
          createdAt: new Date(now).toISOString(),
          updatedAt: new Date(now).toISOString(),
        }),
      );
    }
    const openHost = async () => {
      const registry = new FileBackedWorkspaceRegistry(workspacePath, logger);
      const receipts = new MessageReceipts(join(cwd, "receipts"));
      const storage = new AgentStorage(join(cwd, "agents"), logger);
      const client = openClient();
      const serverId = generation && outcome === "new-host" ? "host-copied" : "host-original";
      const manager = new AgentManager({
        clients: { codex: client },
        registry: storage,
        workspaceRegistry: registry,
        logger,
        serverId,
      });
      const deferral = new WorkspaceDeferral(registry, logger, () => now, receipts);
      const recovery = new AgentLimitRecovery({
        manager,
        storage,
        deferral,
        receipts,
        workspaces: registry,
        isWorkspaceArchiving: (id) => isWorkspaceArchivePending(registry, id),
        serverId,
        logger,
        now: () => now,
      });
      manager.workspaceDeferral = deferral;
      manager.limitRecovery = recovery;
      await deferral.start();
      await recovery.start();
      onTestFinished(() => {
        deferral.stop();
        recovery.stop();
      });
      return { manager, registry, receipts, storage, client, deferral, recovery };
    };

    const first = await openHost();
    const agent = await first.manager.createAgent(
      { cwd, provider: "codex", model: "gpt-5.4" },
      undefined,
      { workspaceId },
    );
    await first.deferral.set({ workspaceId: "same-path-sibling", action: "park" });
    await first.deferral.set({ workspaceId, action: "park" });
    await expect(first.manager.runAgent(agent.id, "Initial task")).rejects.toThrow("quota resets");
    await first.manager.flush();
    await vi.waitFor(async () => {
      expect((await first.registry.get(workspaceId))?.parkedAt).toBeUndefined();
      expect((await first.registry.get("same-path-sibling"))?.parkedAt).toBeTruthy();
      expect((await first.storage.get(agent.id))?.failedConversationLimit?.turnId).toBe(
        originalTurnId,
      );
    });
    expect(toAgentPayload(first.manager.getAgent(agent.id)!).conversationLimit).toEqual({
      turnId: originalTurnId,
      limitId: "conversation",
      resetsAt,
    });

    const request = {
      workspaceId,
      agentId: agent.id,
      turnId: originalTurnId,
      action: "continue",
    } as const;
    await expect(
      first.recovery.set({ ...request, workspaceId: "same-path-sibling" }),
    ).rejects.toThrow("unavailable");
    await expect(first.recovery.set({ ...request, turnId: "old-failure" })).rejects.toThrow(
      "current",
    );
    await first.recovery.set({ ...request, action: "sleep" });
    expect((await first.storage.get(agent.id))?.limitContinuation).toBeUndefined();
    expect(received).toEqual(["Initial task"]);
    await first.recovery.set(request);
    const scheduled = (await first.storage.get(agent.id))?.limitContinuation;
    expect(scheduled?.status).toBe("scheduled");
    await first.recovery.set(request);
    expect((await first.storage.get(agent.id))?.limitContinuation).toEqual(scheduled);

    const beforeRestart = {
      "model-round-trip": async () => {
        await first.manager.setAgentModel(agent.id, "gpt-5.4-mini");
        await first.manager.flush();
        expect(toAgentPayload(first.manager.getAgent(agent.id)!).conversationLimit).toBeUndefined();
        expect((await first.storage.get(agent.id))?.limitContinuation?.status).toBe("cancelled");
        await first.manager.setAgentModel(agent.id, "gpt-5.4");
      },
      "reset-closed": async () => {
        await first.manager.closeAgent(agent.id);
        await reset();
      },
      "reset-live": reset,
    } satisfies Partial<Record<typeof outcome, () => Promise<void>>>;
    async function reset() {
      await first.manager.resetAgentSession(agent.id, { clearVisibleTimeline: true });
      const resetRecord = await first.storage.get(agent.id);
      expect(resetRecord?.failedConversationLimit).toBeUndefined();
      expect(resetRecord?.limitContinuation?.status).toBe("cancelled");
    }
    const setup: Partial<Record<typeof outcome, () => Promise<void>>> = beforeRestart;
    await setup[outcome]?.();
    if (outcome === "manual") {
      await first.manager.runAgent(agent.id, "Manual continuation");
      await vi.waitFor(async () => {
        expect((await first.storage.get(agent.id))?.limitContinuation?.status).toBe("cancelled");
      });
    }
    if (outcome === "override") {
      await first.deferral.set({ workspaceId, action: "park" });
      await vi.waitFor(async () => {
        expect((await first.storage.get(agent.id))?.limitContinuation?.status).toBe("cancelled");
      });
    }
    first.recovery.stop();
    first.deferral.stop();
    if (outcome !== "reset-closed") await first.manager.closeAgent(agent.id);
    now += 60_001;
    generation++;

    const restarted = await openHost();
    const handoffOverrides: Partial<Record<typeof outcome, () => void>> = {
      "manual-race": () => {
        restarted.manager.notifyHumanWorkspaceMessage(agent.id);
      },
      "archive-race": () => {
        trackExternalWorkspaceArchive(restarted.registry, [workspaceId], true);
        restarted.recovery.onWorkspaceArchiveStarted(workspaceId);
      },
    };
    const atHandoff = handoffOverrides[outcome];
    if (atHandoff) {
      await continuationAtHandoff.promise;
      try {
        atHandoff();
        await vi.waitFor(async () => {
          expect((await restarted.storage.get(agent.id))?.limitContinuation?.status).toBe(
            "cancelled",
          );
        });
      } finally {
        releaseHandoff.resolve();
      }
      await vi.waitFor(() => expect(restarted.manager.hasInFlightRun(agent.id)).toBe(false));
      if (outcome === "manual-race") {
        await restarted.manager.runAgent(agent.id, "Manual continuation");
      }
    }
    const expectedStatus = {
      accepted: "accepted",
      unknown: "unknown",
      manual: "cancelled",
      "manual-race": "cancelled",
      "archive-race": "cancelled",
      override: "cancelled",
      "new-host": "cancelled",
      reconfigured: "failed",
      rejected: "failed",
      "model-round-trip": "cancelled",
      "reset-closed": "cancelled",
      "reset-live": "cancelled",
    }[outcome];
    await vi.waitFor(async () => {
      expect((await restarted.storage.get(agent.id))?.limitContinuation?.status).toBe(
        expectedStatus,
      );
      if (outcome === "unknown") {
        expect(await restarted.receipts.outcome(agent.id, scheduled!.messageId)).toBe("unknown");
        expect(received).toContain("Continue from where you left off.");
      }
    });
    if (
      ["accepted", "unknown", "rejected", "reconfigured", "manual-race", "archive-race"].includes(
        outcome,
      )
    ) {
      expect(resumeHandles).toEqual([sessionId]);
      expect(restarted.client.createSession).not.toHaveBeenCalled();
      expect(restarted.manager.getAgent(agent.id)?.persistence?.sessionId).toBe(sessionId);
    } else {
      expect(resumeHandles).toEqual([]);
    }
    const continuationPrompts = {
      accepted: ["Continue from where you left off."],
      unknown: ["Continue from where you left off."],
      rejected: ["Continue from where you left off."],
      manual: ["Manual continuation"],
      "manual-race": ["Manual continuation"],
      "archive-race": [],
      override: [],
      "new-host": [],
      reconfigured: [],
      "model-round-trip": [],
      "reset-closed": [],
      "reset-live": [],
    };
    expect(received).toEqual(["Initial task", ...continuationPrompts[outcome]]);
    restarted.recovery.stop();
    restarted.deferral.stop();
    if (restarted.manager.getAgent(agent.id)) await restarted.manager.closeAgent(agent.id);
    const reopened = await openHost();
    expect((await reopened.storage.get(agent.id))?.limitContinuation?.status).toBe(expectedStatus);
    expect(reopened.manager.getAgent(agent.id)).toBeNull();
  },
);

test("importProviderSession keeps the stats the provider reported with its history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-metrics-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const turnMetrics = [{ label: "Elapsed", value: "1.2s" }];
  const sessionMetrics = [{ label: "Cost", value: "$0.011" }];

  class ImportClient extends TestAgentClient {
    async importSession(input: ImportProviderSessionInput) {
      return {
        session,
        config: { provider: "codex" as const, cwd: workdir },
        persistence: {
          provider: "codex" as const,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
          metadata: { provider: "codex", cwd: workdir },
        },
        timeline: [
          { item: { type: "user_message" as const, text: "Hi" } },
          { item: { type: "assistant_message" as const, text: "Done" }, turnMetrics },
          { item: { type: "user_message" as const, text: "Again" } },
          { item: { type: "assistant_message" as const, text: "Done again" } },
        ],
        sessionMetrics,
      };
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ImportClient() },
    registry: storage,
    logger,
  });
  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "thread-selected",
    cwd: workdir,
    workspaceId: "ws-imported",
  });

  expect(imported.sessionMetrics).toEqual(sessionMetrics);
  expect(
    manager.fetchTimeline(imported.id).rows.map((row) => [row.item.type, row.turnMetrics ?? null]),
  ).toEqual([
    ["user_message", null],
    ["assistant_message", turnMetrics],
    ["user_message", null],
    ["assistant_message", null],
  ]);
});

test("only the current main may refresh a direct writable lead's commit policy", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "paseo-commit-policy-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const resumed: Array<Partial<AgentSessionConfig> | undefined> = [];
  class Session extends TestAgentSession {
    override readonly capabilities = { ...TEST_CAPABILITIES, supportsSessionPersistence: true };
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new Session(config);
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ) {
      resumed.push(config);
      return new Session({ ...config, provider: "codex", cwd });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    await Promise.all(manager.listAgents().map(({ id }) => manager.closeAgent(id)));
    rmSync(cwd, { recursive: true, force: true });
  });
  const config = { provider: "codex", cwd };
  const main = await manager.createAgent(config, undefined, {
    workspaceId: "one",
    labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
  });
  const createChild = (workspaceId: string, playbook: string) =>
    manager.createAgent(config, undefined, {
      workspaceId,
      labels: {
        [PARENT_AGENT_ID_LABEL]: main.id,
        [LEAD_PLAYBOOK_LABEL]: playbook,
        [LEAD_COMMIT_POLICY_LABEL]: "none",
      },
    });
  const lead = await createChild("one", "batch_implement");
  const readOnly = await createChild("one", "readonly_cr");
  const elsewhere = await manager.createAgent(config, undefined, {
    workspaceId: "two",
    labels: { [LEAD_PLAYBOOK_LABEL]: "batch_implement" },
  });
  await expect(manager.setLeadCommitPolicy(lead.id, lead.id, "scoped_only")).rejects.toThrow(
    "current workspace Main Control",
  );
  for (const other of [readOnly, elsewhere, main]) {
    await expect(manager.setLeadCommitPolicy(main.id, other.id, "scoped_only")).rejects.toThrow(
      "direct, local, writable",
    );
  }
  await manager.setLeadCommitPolicy(main.id, lead.id, "scoped_only");
  await manager.runAgent(lead.id, "Check the updated commit policy");
  expect((await storage.get(lead.id))?.labels[LEAD_COMMIT_POLICY_LABEL]).toBe("scoped_only");
  expect(resumed.at(-1)?.daemonAppendSystemPrompt).toContain("git commit --only");
});

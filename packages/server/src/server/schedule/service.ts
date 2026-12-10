import { formatSystemNotificationPrompt } from "../agent/agent-messages/index.js";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentSessionConfig, AgentTimelineItem } from "../agent/agent-sdk-types.js";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import { curateAgentActivity } from "../agent/activity-curator.js";
import { ensureAgentLoaded } from "../agent/agent-loading.js";
import { startAgentRun, type AgentRunController } from "../agent/agent-prompt.js";
import { resolveCreateAgentTitles } from "../agent/create-agent-title.js";
import { type BoundCreateAgentCommand, formatProviderModel } from "../agent/create-agent/create.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { generateWorkspaceId } from "../workspace-registry-model.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../worktree-session.js";
import {
  ScheduleStore,
  type PersistedSchedule as StoredSchedule,
  type PersistedScheduleRun,
} from "./store.js";
import {
  computeAgentDepth,
  MAX_SUBAGENT_DEPTH,
  readAgentHierarchyPath,
} from "../agent/hierarchy-policy.js";
import { isMainControlAgentLabels } from "@getpaseo/protocol/agent-labels";
import { computeNextRunAt, validateScheduleCadence } from "./cron.js";
import { foldFeatureValues } from "../agent/option-controls.js";
import type {
  CreateScheduleInput,
  ScheduleExecutionResult,
  ScheduleRun,
  ScheduleRunResult,
  ScheduleRunWorkspace,
  ScheduleTarget,
  ScheduleWorkbenchCursor,
  ScheduleWorkbenchPlan,
  ScheduleWorkbenchRun,
  StoredSchedule as PublicSchedule,
  UpdateScheduleInput,
  UpdateScheduleNewAgentConfig,
} from "@getpaseo/protocol/schedule/types";
import type { FirstAgentContext } from "@getpaseo/protocol/messages";

const SCHEDULE_TICK_INTERVAL_MS = 1000;
const RUN_SUMMARY_BYTES = 1024;
// JSON escaping can expand bytes sixfold. With bounded request IDs, the
// complete get_run_result response frame stays below 64 KiB.
const RUN_RESULT_PAGE_BYTES = 8 * 1024;

function publicSchedule({
  callerAgentId: _callerAgentId,
  executionSession: _executionSession,
  runs,
  ...schedule
}: StoredSchedule): PublicSchedule {
  return {
    ...schedule,
    runs: runs.map(
      ({
        finalAssistantText: _text,
        archiveOnFinish: _policy,
        archive: _archive,
        sessionGeneration: _generation,
        providerTurnId: _turn,
        timelineText: _timeline,
        unread: _unread,
        ...run
      }) => run,
    ),
  };
}

function compareRunPositions(
  left: ScheduleWorkbenchCursor,
  right: ScheduleWorkbenchCursor,
): number {
  if (left.startedAt !== right.startedAt) return left.startedAt < right.startedAt ? 1 : -1;
  if (left.runId === right.runId) return 0;
  return left.runId < right.runId ? 1 : -1;
}

function runPosition(run: ScheduleRun): ScheduleWorkbenchCursor {
  return { startedAt: run.startedAt, runId: run.id };
}

function utf8End(bytes: Buffer, start: number, limit: number): number {
  let end = Math.min(start + limit, bytes.length);
  while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return end;
}

function summarizeRunText(text: string | null): string | null {
  if (text === null || text.length <= RUN_SUMMARY_BYTES / 3) return text;
  // Only the prefix can fit; include an extra code unit to preserve a surrogate
  // pair straddling the slice boundary before UTF-8 truncation.
  const bytes = Buffer.from(text.slice(0, RUN_SUMMARY_BYTES + 1));
  return bytes.toString("utf8", 0, utf8End(bytes, 0, RUN_SUMMARY_BYTES));
}

function readRunResult(run: PersistedScheduleRun): {
  text: string | null;
  source: ScheduleRunResult["source"];
} {
  // COMPAT(scheduleRunResult): added after v0.17.4. Keep until older run records
  // have expired or been migrated to record where their output came from.
  if (run.finalAssistantText === undefined) {
    return { text: run.output, source: run.output === null ? null : "legacy_output" };
  }
  return {
    text: run.finalAssistantText,
    source: run.finalAssistantText === null ? null : "final_assistant",
  };
}

// A run failed because its target no longer exists: the agent was deleted or
// archived, or a new-agent cwd was removed. These are permanent, so the schedule
// is completed instead of retried until it burns down to its expiry.
export class ScheduleTargetGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleTargetGoneError";
  }
}

export class ScheduleNotFoundError extends Error {
  constructor(id: string) {
    super(`Schedule not found: ${id}`);
    this.name = "ScheduleNotFoundError";
  }
}

export class ScheduleStateConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleStateConflictError";
  }
}

export class ScheduleRunNotFoundError extends Error {
  constructor(runId: string) {
    super(`Schedule run not found: ${runId}`);
    this.name = "ScheduleRunNotFoundError";
  }
}

export class ScheduleResultOffsetError extends Error {
  constructor() {
    super("The schedule result offset must be a UTF-8 boundary in the result");
    this.name = "ScheduleResultOffsetError";
  }
}

export const MAIN_CONTROL_SCHEDULE_TARGET_ERROR =
  "Schedules for Main Control must start an independent workspace task (new-agent). Use create_schedule instead of attaching a heartbeat to Main Control.";

class MainControlScheduleTargetError extends ScheduleStateConflictError {
  constructor() {
    super(MAIN_CONTROL_SCHEDULE_TARGET_ERROR);
  }
}

class ScheduleSessionUnavailableError extends Error {}

function unavailableReusableSession() {
  return new ScheduleSessionUnavailableError(
    "The plan's session is unavailable. Reset the plan's execution mode to start a new session.",
  );
}

function matchesReusableSessionBinding(
  record: StoredAgentRecord,
  workspaceId: string,
  labels: Record<string, string>,
): boolean {
  return (
    !record.archivedAt &&
    record.workspaceId === workspaceId &&
    record.labels?.["paseo.schedule-id"] === labels["paseo.schedule-id"] &&
    record.labels["paseo.schedule-generation"] === labels["paseo.schedule-generation"]
  );
}

function awaitingClaudeFirstPromptSwitchId(record: StoredAgentRecord): string | null {
  return record.provider === "claude" &&
    record.awaitingClaudeFirstPrompt === true &&
    !record.persistence &&
    record.runtimeInfo?.sessionId === null
    ? record.timelinePrefixSwitchId || null
    : null;
}

type ReusableScheduleTarget = Extract<ScheduleTarget, { type: "new-agent" }>;

function usesReusableSession(
  target: ScheduleTarget,
): target is ReusableScheduleTarget & { config: { executionMode: "reuse-session" } } {
  return target.type === "new-agent" && target.config.executionMode === "reuse-session";
}

function validateScheduleExecutionMode(target: ScheduleTarget): void {
  if (usesReusableSession(target) && target.config.isolation === "worktree") {
    throw new ScheduleStateConflictError(
      "Reusing a schedule session requires the project directory",
    );
  }
}

function reusableSessionConfigKey(config: ReusableScheduleTarget["config"]): string {
  const { title: _title, ...sessionConfig } = buildScheduleAgentConfig(config);
  return createHash("sha256").update(JSON.stringify(sessionConfig)).digest("hex");
}

function formatScheduleProcessItem(item: AgentTimelineItem): string | null {
  switch (item.type) {
    case "assistant_message":
      return item.text;
    case "tool_call":
      return `Tool: ${item.name} (${item.status})`;
    case "error":
    case "notification":
      return item.message;
    case "compaction":
      return `Context compaction: ${item.status}`;
    default:
      return null;
  }
}

function scheduleProcessItemKey(item: AgentTimelineItem, index: number): string {
  if (item.type === "tool_call") return `tool:${item.callId}`;
  if (item.type === "assistant_message" && item.messageId) return `assistant:${item.messageId}`;
  return `item:${index}`;
}

function advanceNextRunAtPast(
  cadence: StoredSchedule["cadence"],
  nextRunAt: Date,
  now: Date,
): Date {
  let next = nextRunAt;
  while (next.getTime() <= now.getTime()) {
    next = computeNextRunAt(cadence, next);
  }
  return next;
}

function trimOptionalName(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildScheduleFireBody(schedule: StoredSchedule, runId: string): string {
  const heading = schedule.name
    ? `Schedule "${schedule.name}" fired (id=${schedule.id}, run=${runId}).`
    : `Schedule fired (id=${schedule.id}, run=${runId}).`;
  return `${heading}\n${schedule.prompt}`;
}

function normalizePrompt(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) {
    throw new Error("Schedule prompt is required");
  }
  return trimmed;
}

function applyNewAgentConfig(
  target: Extract<ScheduleTarget, { type: "new-agent" }>,
  patch: UpdateScheduleNewAgentConfig,
): Extract<ScheduleTarget, { type: "new-agent" }> {
  const config = { ...target.config };
  if (patch.provider !== undefined) {
    const trimmed = patch.provider.trim();
    if (!trimmed) {
      throw new Error("provider cannot be empty");
    }
    config.provider = trimmed;
  }
  if (patch.cwd !== undefined) {
    const trimmed = patch.cwd.trim();
    if (!trimmed) {
      throw new Error("cwd cannot be empty");
    }
    config.cwd = trimmed;
  }
  if (patch.model !== undefined) {
    const trimmed = patch.model?.trim();
    if (trimmed) {
      config.model = trimmed;
    } else {
      delete config.model;
    }
  }
  if (patch.modeId !== undefined) {
    const trimmed = patch.modeId?.trim();
    if (trimmed) {
      config.modeId = trimmed;
    } else {
      delete config.modeId;
    }
  }
  if (patch.thinkingOptionId !== undefined) {
    const trimmed = patch.thinkingOptionId?.trim();
    if (trimmed) {
      config.thinkingOptionId = trimmed;
    } else {
      delete config.thinkingOptionId;
    }
  }
  if (patch.archiveOnFinish !== undefined) {
    config.archiveOnFinish = patch.archiveOnFinish;
  }
  if (patch.isolation !== undefined) {
    config.isolation = patch.isolation;
  }
  if (patch.executionMode !== undefined) {
    config.executionMode = patch.executionMode;
  }
  return { ...target, config };
}

function normalizeMaxRuns(value: number | null | undefined): number | null {
  if (value == null) {
    return null;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("maxRuns must be a positive integer");
  }
  return value;
}

function countCompletedRuns(schedule: StoredSchedule): number {
  return schedule.runs.filter((run) => run.status !== "running").length;
}

function shouldArchiveScheduleRunWorkspace(input: {
  agentId: string | null;
  archiveOnFinish?: boolean;
}): boolean {
  return input.agentId === null || (input.archiveOnFinish ?? true);
}

function shouldCompleteSchedule(schedule: StoredSchedule, now: Date): boolean {
  if (schedule.expiresAt && new Date(schedule.expiresAt).getTime() <= now.getTime()) {
    return true;
  }
  if (schedule.maxRuns == null) {
    return false;
  }
  return countCompletedRuns(schedule) >= schedule.maxRuns;
}

function requireSchedule(schedule: StoredSchedule | null, id: string): StoredSchedule {
  if (!schedule) {
    throw new ScheduleNotFoundError(id);
  }
  return schedule;
}

type WorkbenchSchedule = StoredSchedule & {
  target: Extract<ScheduleTarget, { type: "new-agent" }>;
};

function isWorkbenchSchedule(schedule: StoredSchedule): schedule is WorkbenchSchedule {
  return schedule.target.type === "new-agent";
}

function requireWorkbenchSchedule(schedule: StoredSchedule | null, id: string): WorkbenchSchedule {
  if (!schedule || !isWorkbenchSchedule(schedule)) throw new ScheduleNotFoundError(id);
  return schedule;
}

function completeSchedule(schedule: StoredSchedule, now: Date): StoredSchedule {
  return {
    ...schedule,
    status: "completed",
    nextRunAt: null,
    pausedAt: null,
    updatedAt: now.toISOString(),
  };
}

function mergeScheduleCadenceTimezone(
  current: StoredSchedule["cadence"],
  next: StoredSchedule["cadence"],
): StoredSchedule["cadence"] {
  if (
    current.type === "cron" &&
    next.type === "cron" &&
    next.timezone === undefined &&
    current.timezone !== undefined
  ) {
    return {
      ...next,
      timezone: current.timezone,
    };
  }
  return next;
}

function buildRunOutput(params: {
  output: string | null;
  timelineText: string;
  finalText: string;
}): string | null {
  if (params.output && params.output.trim().length > 0) {
    return params.output;
  }
  if (params.finalText.trim().length > 0) {
    return params.finalText.trim();
  }
  if (params.timelineText.trim().length > 0) {
    return params.timelineText.trim();
  }
  return null;
}

type ScheduleAgentManager = Pick<
  AgentRunController,
  | "getAgent"
  | "reloadAgentSession"
  | "reloadStalePluginSession"
  | "tryRunOutOfBand"
  | "hasInFlightRun"
  | "replaceAgentRun"
  | "steerOrReplaceActiveTurn"
  | "streamAgent"
> &
  Pick<
    AgentManager,
    | "createAgentFromRecord"
    | "getRegisteredProviderIds"
    | "hydrateTimelineFromProvider"
    | "resumeAgentFromPersistence"
    | "runAgent"
    | "waitForAgentEvent"
    | "waitForAgentClose"
    | "cancelAgentRun"
    | "setDaemonBackgroundWork"
    | "removeDaemonBackgroundWork"
  > &
  Partial<Pick<AgentManager, "getProviderFailover" | "applyFailoverRoutingForDispatch">>;

interface ScheduleWorkspaceCreateInput {
  cwd: string;
  firstAgentContext: FirstAgentContext;
  schedule?: { id: string; workspaceId: string };
}

interface ScheduleRunOutcome {
  scheduleId: string;
  runId: string;
  endedAt: Date;
  status: "succeeded" | "failed";
  agentId: string | null;
  output: string | null;
  finalAssistantText?: string | null;
  error: string | null;
  targetGone: boolean;
  targetBlocked?: boolean;
  manual: boolean;
}

interface ActiveReusableRun {
  runId: string;
  agentId?: string;
  canceled: boolean;
  terminal: boolean;
}

interface ReusableSessionAdmission {
  admitScheduledSession(record: StoredAgentRecord | null): void;
}

export interface ScheduleServiceOptions {
  paseoHome: string;
  logger: Logger;
  agentManager: ScheduleAgentManager;
  agentStorage: AgentStorage;
  createAgent: BoundCreateAgentCommand;
  createDirectoryWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<PersistedWorkspaceRecord>;
  createPaseoWorktreeWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<CreatePaseoWorktreeWorkflowResult>;
  getWorkspace?: (workspaceId: string) => Promise<PersistedWorkspaceRecord | null>;
  assertWorkspaceAutomationAllowed?: (workspaceId: string) => Promise<void>;
  archiveWorkspace: (workspaceId: string) => Promise<void>;
  now?: () => Date;
  runner?: (schedule: StoredSchedule, runId: string) => Promise<ScheduleExecutionResult>;
}

export class ScheduleService {
  private readonly store: ScheduleStore;
  private readonly logger: Logger;
  private readonly agentManager: ScheduleAgentManager;
  private readonly agentStorage: AgentStorage;
  private readonly createAgent: BoundCreateAgentCommand;
  private readonly createDirectoryWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<PersistedWorkspaceRecord>;
  private readonly createPaseoWorktreeWorkspace: (
    input: ScheduleWorkspaceCreateInput,
  ) => Promise<CreatePaseoWorktreeWorkflowResult>;
  private readonly archiveWorkspace: (workspaceId: string) => Promise<void>;
  private readonly getWorkspace: NonNullable<ScheduleServiceOptions["getWorkspace"]>;
  private readonly assertWorkspaceAutomationAllowed: ScheduleServiceOptions["assertWorkspaceAutomationAllowed"];
  private readonly now: () => Date;
  private readonly runner: (
    schedule: StoredSchedule,
    runId: string,
  ) => Promise<ScheduleExecutionResult>;
  private readonly runningScheduleIds = new Set<string>();
  private readonly activeReusableRuns = new Map<string, ActiveReusableRun>();
  private readonly pendingRunOutcomes = new Map<string, ScheduleRunOutcome>();
  private readonly heartbeatStops = new Map<string, () => Promise<void>>();
  private recovering = false;
  private tickTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ScheduleServiceOptions) {
    this.logger = options.logger.child({ module: "schedule-service" });
    this.agentManager = options.agentManager;
    this.store = new ScheduleStore(
      join(options.paseoHome, "schedules"),
      this.logger,
      (schedule, change) => this.syncHeartbeat(schedule, change),
    );
    this.agentStorage = options.agentStorage;
    this.createAgent = options.createAgent;
    this.createDirectoryWorkspace = options.createDirectoryWorkspace;
    this.createPaseoWorktreeWorkspace = options.createPaseoWorktreeWorkspace;
    this.archiveWorkspace = options.archiveWorkspace;
    this.getWorkspace = options.getWorkspace ?? (() => Promise.resolve(null));
    this.assertWorkspaceAutomationAllowed = options.assertWorkspaceAutomationAllowed;
    this.now = options.now ?? (() => new Date());
    this.runner = options.runner ?? ((schedule, runId) => this.executeSchedule(schedule, runId));
  }

  async start(): Promise<void> {
    if (this.tickTimer) {
      return;
    }
    this.recovering = true;
    try {
      await this.recoverInterruptedRuns();
      await this.sweepOrphanedSchedules();
    } finally {
      this.recovering = false;
    }
    for (const schedule of await this.store.list()) {
      this.syncHeartbeat(schedule, "write");
    }
    const timer = setInterval(() => {
      void this.tick().catch((error) => {
        this.logger.error({ err: error }, "Failed to process schedule tick");
      });
    }, SCHEDULE_TICK_INTERVAL_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.tickTimer = timer;
  }

  async stop(): Promise<void> {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private async assertScheduleCaller(
    target: ScheduleTarget,
    callerAgentId?: string,
  ): Promise<void> {
    if (target.type !== "new-agent" || !callerAgentId) return;
    const path = await readAgentHierarchyPath(callerAgentId, async (id) => {
      const stored = await this.agentStorage.get(id);
      return stored?.archivedAt ? stored : (this.agentManager.getAgent(id) ?? stored);
    });
    const caller = path.get(callerAgentId);
    if (
      !caller ||
      caller.archivedAt ||
      computeAgentDepth(callerAgentId, (id) => path.get(id)) >= MAX_SUBAGENT_DEPTH
    ) {
      throw new ScheduleStateConflictError(
        "This agent cannot start new-agent schedules under its current hierarchy role.",
      );
    }
  }

  private async assertScheduleTarget(target: ScheduleTarget): Promise<void> {
    validateScheduleExecutionMode(target);
    if (target.type !== "agent") return;
    const stored = await this.agentStorage.get(target.agentId);
    const live = this.agentManager.getAgent(target.agentId);
    if (isMainControlAgentLabels(live?.labels ?? stored?.labels)) {
      throw new MainControlScheduleTargetError();
    }
  }

  async create(input: CreateScheduleInput & { callerAgentId?: string }): Promise<PublicSchedule> {
    await this.assertScheduleTarget(input.target);
    await this.assertScheduleCaller(input.target, input.callerAgentId);
    const prompt = normalizePrompt(input.prompt);
    validateScheduleCadence(input.cadence);
    return this.createScheduleRecord(input, {
      name: trimOptionalName(input.name),
      prompt,
      target: input.target,
    });
  }

  private async createScheduleRecord(
    input: CreateScheduleInput & { callerAgentId?: string },
    fields: { name: string | null; prompt: string; target: ScheduleTarget },
  ): Promise<PublicSchedule> {
    return publicSchedule(await this.store.create(this.buildScheduleRecord(input, fields)));
  }

  private buildScheduleRecord(
    input: CreateScheduleInput & { callerAgentId?: string },
    fields: { name: string | null; prompt: string; target: ScheduleTarget },
  ): Omit<StoredSchedule, "id"> {
    const now = this.now();
    const runOnCreate = input.runOnCreate ?? input.cadence.type === "every";
    const nextRunAt = runOnCreate ? now : computeNextRunAt(input.cadence, now);
    return {
      name: fields.name,
      prompt: fields.prompt,
      cadence: input.cadence,
      target: fields.target,
      ...(fields.target.type === "new-agent" && input.callerAgentId
        ? { callerAgentId: input.callerAgentId }
        : {}),
      status: "active",
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      nextRunAt: nextRunAt.toISOString(),
      lastRunAt: null,
      pausedAt: null,
      expiresAt: input.expiresAt ?? null,
      maxRuns: normalizeMaxRuns(input.maxRuns),
      runs: [],
    };
  }

  // Idempotent create for the MCP write path: repeating a create with the same
  // name and target (e.g. babysit-pr re-registering its heartbeat) refreshes the
  // existing non-completed schedule in place instead of minting a duplicate.
  async createOrReplace(
    input: CreateScheduleInput & { callerAgentId?: string },
  ): Promise<PublicSchedule> {
    await this.assertScheduleTarget(input.target);
    await this.assertScheduleCaller(input.target, input.callerAgentId);
    const name = trimOptionalName(input.name);
    const prompt = normalizePrompt(input.prompt);
    validateScheduleCadence(input.cadence);
    if (name === null) {
      return this.createScheduleRecord(input, { name, prompt, target: input.target });
    }

    const inputTarget = input.target;
    const schedule = await this.store.upsertByNameAndTarget(name, inputTarget, {
      create: async () => {
        return this.buildScheduleRecord(input, { name, prompt, target: inputTarget });
      },
      update: async (current) => {
        const now = this.now();
        const cadence = mergeScheduleCadenceTimezone(current.cadence, input.cadence);
        const runOnCreate = input.runOnCreate ?? cadence.type === "every";
        const nextRunAt = runOnCreate ? now : computeNextRunAt(cadence, now);
        return {
          ...current,
          name,
          prompt,
          cadence,
          target: inputTarget,
          ...(inputTarget.type === "new-agent" && input.callerAgentId
            ? { callerAgentId: input.callerAgentId }
            : {}),
          status: "active",
          pausedAt: null,
          nextRunAt: nextRunAt.toISOString(),
          expiresAt: input.expiresAt ?? null,
          maxRuns: normalizeMaxRuns(input.maxRuns),
          updatedAt: now.toISOString(),
        };
      },
    });
    return publicSchedule(schedule);
  }

  async list(): Promise<PublicSchedule[]> {
    return (await this.store.list()).map(publicSchedule);
  }

  async listWorkbenchPlans(): Promise<ScheduleWorkbenchPlan[]> {
    const schedules = (await this.store.list()).filter(isWorkbenchSchedule);
    const runViews = this.createRunViewReader();
    return Promise.all(schedules.map((schedule) => this.toWorkbenchPlan(schedule, runViews)));
  }

  async listWorkbenchRuns(input: {
    scheduleId: string;
    cursor?: ScheduleWorkbenchCursor;
    limit?: number;
  }): Promise<{ runs: ScheduleWorkbenchRun[]; nextCursor: ScheduleWorkbenchCursor | null }> {
    const schedule = requireWorkbenchSchedule(
      await this.store.get(input.scheduleId),
      input.scheduleId,
    );
    const { cursor, limit = 20 } = input;
    const ordered = schedule.runs
      .filter((run) => !cursor || compareRunPositions(runPosition(run), cursor) > 0)
      .sort((left, right) => compareRunPositions(runPosition(left), runPosition(right)));
    const page = ordered.slice(0, limit);
    const toView = this.createRunViewReader();
    return {
      runs: await Promise.all(page.map((run) => toView(schedule.id, run))),
      nextCursor: ordered.length > limit ? runPosition(page[limit - 1]) : null,
    };
  }

  async markWorkbenchRunRead({ scheduleId, runId }: { scheduleId: string; runId: string }) {
    const updated = await this.store.update(scheduleId, (schedule) => {
      requireWorkbenchSchedule(schedule, scheduleId);
      const run = schedule.runs.find((candidate) => candidate.id === runId);
      if (!run) throw new ScheduleRunNotFoundError(runId);
      if (run.unread !== true) return schedule;
      return {
        ...schedule,
        runs: schedule.runs.map((candidate) =>
          candidate.id === runId ? { ...candidate, unread: false } : candidate,
        ),
      };
    });
    requireWorkbenchSchedule(updated, scheduleId);
  }

  async getWorkbenchRunResult(input: {
    scheduleId: string;
    runId: string;
    offset?: number;
    view?: "timeline";
  }): Promise<ScheduleRunResult> {
    const schedule = requireWorkbenchSchedule(
      await this.store.get(input.scheduleId),
      input.scheduleId,
    );
    const run = schedule.runs.find((candidate) => candidate.id === input.runId);
    if (!run) throw new ScheduleRunNotFoundError(input.runId);
    const timeline = input.view === "timeline";
    const { text, source } = timeline
      ? { text: run.timelineText, source: null }
      : readRunResult(run);
    const offset = input.offset ?? 0;
    if ((!timeline && run.status === "running") || !text) {
      if (offset !== 0) throw new ScheduleResultOffsetError();
      return {
        state: run.status === "running" ? "running" : "empty",
        source: null,
        text: null,
        totalBytes: 0,
        nextOffset: null,
      };
    }
    const bytes = Buffer.from(text);
    if (offset > bytes.length || (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80)) {
      throw new ScheduleResultOffsetError();
    }
    const end = utf8End(bytes, offset, RUN_RESULT_PAGE_BYTES);
    return {
      state: "available",
      source,
      text: bytes.toString("utf8", offset, end),
      totalBytes: bytes.length,
      nextOffset: end < bytes.length ? end : null,
    };
  }

  private async toWorkbenchPlan(
    { callerAgentId: _caller, executionSession: _session, runs, ...plan }: WorkbenchSchedule,
    toView: ReturnType<ScheduleService["createRunViewReader"]>,
  ): Promise<ScheduleWorkbenchPlan> {
    const ordered = [...runs].sort((left, right) =>
      compareRunPositions(runPosition(left), runPosition(right)),
    );
    const running = ordered.filter((run) => run.status === "running");
    const recent = ordered.filter((run) => run.status !== "running").slice(0, 3);
    return {
      ...plan,
      runCount: runs.length,
      succeededRunCount: runs.filter((run) => run.status === "succeeded").length,
      recentRuns: await Promise.all([...running, ...recent].map((run) => toView(plan.id, run))),
    };
  }

  private createRunViewReader() {
    const now = this.now().getTime();
    let owners:
      | Promise<Map<string, Map<string, { workspaceId?: string; agentId: string } | null>>>
      | undefined;
    return async (scheduleId: string, run: PersistedScheduleRun): Promise<ScheduleWorkbenchRun> => {
      let { workspaceId = null, agentId } = run;
      if (!workspaceId && run.finalAssistantText === undefined) {
        // COMPAT(scheduleRunWorkspace): added after v0.17.4. Keep until records
        // predating workspace IDs have expired or have proven IDs backfilled.
        owners ??= this.readLegacyRunOwners();
        const owner = (await owners).get(scheduleId)?.get(run.id);
        if (owner?.workspaceId && (!agentId || agentId === owner.agentId)) {
          workspaceId = owner.workspaceId;
          agentId = owner.agentId;
        }
      }
      const workspace = await this.readRunWorkspace(workspaceId, agentId);
      const duration = (run.endedAt ? Date.parse(run.endedAt) : now) - Date.parse(run.startedAt);
      return {
        ...runPosition(run),
        scheduledFor: run.scheduledFor,
        endedAt: run.endedAt,
        status: run.status,
        durationMs: Number.isFinite(duration) ? Math.max(0, duration) : 0,
        summary: summarizeRunText(readRunResult(run).text),
        error: summarizeRunText(run.error),
        workspace,
        sessionGeneration: run.sessionGeneration,
        unread: run.unread,
        archive:
          run.archive?.state === "failed"
            ? { state: "failed", error: summarizeRunText(run.archive.error) ?? "" }
            : (run.archive ?? null),
      };
    };
  }

  private async readLegacyRunOwners() {
    const owners = new Map<string, Map<string, { workspaceId?: string; agentId: string } | null>>();
    for (const agent of await this.agentStorage.listAll()) {
      const scheduleId = agent.labels?.["paseo.schedule-id"];
      const runId = agent.labels?.["paseo.schedule-run"];
      if (!scheduleId || !runId) continue;
      let runs = owners.get(scheduleId);
      if (!runs) {
        runs = new Map();
        owners.set(scheduleId, runs);
      }
      runs.set(
        runId,
        runs.has(runId) ? null : { agentId: agent.id, workspaceId: agent.workspaceId },
      );
    }
    return owners;
  }

  private async readRunWorkspace(
    workspaceId: string | null,
    agentId: string | null,
  ): Promise<ScheduleRunWorkspace> {
    const workspace = workspaceId ? await this.getWorkspace(workspaceId) : null;
    if (workspace) {
      if (agentId) {
        const agent = this.agentManager.getAgent(agentId) ?? (await this.agentStorage.get(agentId));
        if (agent?.workspaceId && agent.workspaceId !== workspaceId) {
          return { workspaceId: null, agentId: null, state: "missing" };
        }
        if (!agent?.workspaceId) {
          return {
            workspaceId,
            agentId: null,
            state: workspace.archivedAt ? "archived" : "active",
          };
        }
      }
      return { workspaceId, agentId, state: workspace.archivedAt ? "archived" : "active" };
    }
    return { workspaceId, agentId, state: workspaceId || agentId ? "missing" : "uncreated" };
  }

  async inspect(id: string): Promise<PublicSchedule> {
    const schedule = await this.store.get(id);
    return publicSchedule(requireSchedule(schedule, id));
  }

  async logs(id: string): Promise<ScheduleRun[]> {
    const schedule = await this.inspect(id);
    return [...schedule.runs].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  }

  async pause(id: string): Promise<PublicSchedule> {
    const paused = await this.store.update(id, (schedule) => {
      if (schedule.status === "completed") {
        throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
      }
      if (schedule.status === "paused") {
        return schedule;
      }
      const now = this.now();
      return {
        ...schedule,
        status: "paused" as const,
        nextRunAt: null,
        pausedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
    });
    return publicSchedule(requireSchedule(paused, id));
  }

  async resume(id: string, callerAgentId?: string): Promise<PublicSchedule> {
    const resumed = await this.store.update(id, async (schedule) => {
      await this.assertScheduleTarget(schedule.target);
      await this.assertScheduleCaller(schedule.target, callerAgentId);
      if (schedule.status === "completed") {
        throw new ScheduleStateConflictError(`Schedule ${id} is already completed`);
      }
      if (schedule.status === "active") {
        return schedule;
      }
      const now = this.now();
      return {
        ...schedule,
        ...(schedule.target.type === "new-agent" && callerAgentId ? { callerAgentId } : {}),
        status: "active" as const,
        pausedAt: null,
        nextRunAt: computeNextRunAt(schedule.cadence, now).toISOString(),
        updatedAt: now.toISOString(),
      };
    });
    return publicSchedule(requireSchedule(resumed, id));
  }

  async update(input: UpdateScheduleInput, callerAgentId?: string): Promise<PublicSchedule> {
    return publicSchedule(await this.updateSchedule(input, callerAgentId));
  }

  async updateWorkbenchPlan(input: UpdateScheduleInput): Promise<ScheduleWorkbenchPlan> {
    const schedule = await this.updateSchedule(input, undefined, true);
    return this.toWorkbenchPlan(
      requireWorkbenchSchedule(schedule, input.id),
      this.createRunViewReader(),
    );
  }

  private async updateSchedule(
    input: UpdateScheduleInput,
    callerAgentId?: string,
    workbench = false,
  ): Promise<StoredSchedule> {
    const next = await this.store.update(input.id, async (schedule) => {
      if (workbench) requireWorkbenchSchedule(schedule, input.id);
      await this.assertScheduleTarget(schedule.target);
      await this.assertScheduleCaller(schedule.target, callerAgentId);
      const now = this.now();
      let updated: StoredSchedule =
        schedule.target.type === "new-agent" && callerAgentId
          ? { ...schedule, callerAgentId }
          : schedule;

      if (input.prompt !== undefined) {
        updated = { ...updated, prompt: normalizePrompt(input.prompt) };
      }

      if (input.name !== undefined) {
        updated = { ...updated, name: trimOptionalName(input.name) };
      }

      if (input.cadence !== undefined) {
        const cadence = mergeScheduleCadenceTimezone(updated.cadence, input.cadence);
        validateScheduleCadence(cadence);
        const nextRunAt =
          updated.status === "active" ? computeNextRunAt(cadence, now).toISOString() : null;
        updated = { ...updated, cadence, nextRunAt };
      }

      if (input.newAgentConfig !== undefined) {
        if (updated.target.type !== "new-agent") {
          throw new Error("new-agent config updates are only valid for new-agent target schedules");
        }
        const patchedTarget = applyNewAgentConfig(updated.target, input.newAgentConfig);
        validateScheduleExecutionMode(patchedTarget);
        updated = {
          ...updated,
          target: patchedTarget,
          ...(updated.executionSession && !usesReusableSession(patchedTarget)
            ? { executionSession: { ...updated.executionSession, configKey: "" } }
            : {}),
        };
      }

      if (input.maxRuns !== undefined) {
        updated = { ...updated, maxRuns: normalizeMaxRuns(input.maxRuns) };
      }

      if (input.expiresAt !== undefined) {
        updated = { ...updated, expiresAt: input.expiresAt };
      }

      return { ...updated, updatedAt: now.toISOString() };
    });
    return requireSchedule(next, input.id);
  }

  async delete(id: string): Promise<void> {
    await this.store.delete(id);
  }

  private syncHeartbeat(schedule: StoredSchedule, change: "write" | "delete"): void {
    if (schedule.target.type !== "agent") {
      return;
    }
    const { agentId } = schedule.target;
    const { id, name, createdAt } = schedule;
    if (change === "delete" || schedule.status !== "active") {
      this.heartbeatStops.delete(id);
      this.agentManager.removeDaemonBackgroundWork({ agentId, namespace: "heartbeat", id });
      return;
    }
    if (this.recovering) {
      return;
    }
    let stop = this.heartbeatStops.get(id);
    if (!stop) {
      const stopHeartbeat = () =>
        this.store.delete(id, (current) => {
          // A queued Stop can reach the store after a pause and resume replaced its row.
          if (
            current?.status !== "active" ||
            current.target.type !== "agent" ||
            current.target.agentId !== agentId ||
            this.heartbeatStops.get(id) !== stopHeartbeat
          ) {
            throw new ScheduleStateConflictError("Background work is no longer available to stop");
          }
        });
      this.heartbeatStops.set(id, stopHeartbeat);
      stop = stopHeartbeat;
    }
    this.agentManager.setDaemonBackgroundWork({
      agentId,
      namespace: "heartbeat",
      id,
      kind: "heartbeat",
      countsAsRunning: false,
      description: name,
      startedAt: createdAt,
      stop,
    });
  }

  async completeForAgent(agentId: string): Promise<number> {
    const now = this.now();
    const schedules = await this.store.list();
    const matches = schedules.filter(
      (schedule) =>
        schedule.target.type === "agent" &&
        schedule.target.agentId === agentId &&
        schedule.status !== "completed",
    );
    const results = await Promise.allSettled(
      matches.map((schedule) => this.completeScheduleForAgent(schedule.id, agentId, now)),
    );
    let completed = 0;
    for (const [index, result] of results.entries()) {
      if (result.status === "fulfilled" && result.value) {
        completed += 1;
      } else if (result.status === "rejected") {
        this.logger.warn(
          {
            err: result.reason,
            scheduleId: matches[index].id,
            agentId,
          },
          "Failed to complete schedule for archived agent; continuing",
        );
      }
    }
    return completed;
  }

  private async completeScheduleForAgent(
    scheduleId: string,
    agentId: string,
    now: Date,
  ): Promise<boolean> {
    let completed = false;
    const updated = await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.target.type !== "agent" ||
        schedule.target.agentId !== agentId ||
        schedule.status === "completed"
      ) {
        return schedule;
      }
      completed = true;
      return completeSchedule(schedule, now);
    });
    requireSchedule(updated, scheduleId);
    return completed;
  }

  async runOnce(id: string, callerAgentId?: string): Promise<PublicSchedule> {
    const claim = await this.claimRun(id, { manual: true, callerAgentId });
    if (claim) await this.executeClaimedRun(claim);
    return this.inspect(id);
  }

  async startWorkbenchRun(id: string): Promise<string> {
    const claim = await this.claimRun(id, { manual: true, workbench: true });
    if (!claim) throw new ScheduleStateConflictError(`Could not claim schedule ${id}`);
    void this.executeClaimedRun(claim).catch((error) => {
      this.logger.error(
        { err: error, scheduleId: id, runId: claim.runId },
        "Failed to save scheduled run",
      );
    });
    return claim.runId;
  }

  async cancelWorkbenchRun(scheduleId: string, runId: string): Promise<void> {
    const active = this.activeReusableRuns.get(scheduleId);
    if (!active || active.runId !== runId || active.terminal) {
      throw new ScheduleStateConflictError("This scheduled run is no longer running");
    }
    if (!active.agentId) {
      active.canceled = true;
      return;
    }
    const cancellation = await this.agentManager.cancelAgentRun(active.agentId);
    if (cancellation.status !== "settled") {
      throw new ScheduleStateConflictError("The scheduled run could not be stopped");
    }
  }

  async tick(): Promise<void> {
    await this.retryPendingRunOutcomes();
    const now = this.now();
    const schedules = await this.store.list();
    for (const schedule of schedules) {
      if (schedule.status !== "active" || !schedule.nextRunAt) {
        continue;
      }
      if (this.runningScheduleIds.has(schedule.id) || this.pendingRunOutcomes.has(schedule.id)) {
        if (
          this.activeReusableRuns.has(schedule.id) &&
          Date.parse(schedule.nextRunAt) <= now.getTime()
        ) {
          await this.skipOccupiedReusableSlot(schedule.id, now);
        }
        continue;
      }
      if (shouldCompleteSchedule(schedule, now)) {
        await this.completeScheduleIfDue(schedule.id, now);
        continue;
      }
      if (new Date(schedule.nextRunAt).getTime() > now.getTime()) {
        continue;
      }
      const claim = await this.claimRun(schedule.id, { manual: false, now });
      if (claim) await this.executeClaimedRun(claim);
    }
  }

  private async skipOccupiedReusableSlot(scheduleId: string, now: Date): Promise<void> {
    await this.store.update(scheduleId, (schedule) => {
      if (
        !this.activeReusableRuns.has(scheduleId) ||
        schedule.status !== "active" ||
        !schedule.nextRunAt ||
        Date.parse(schedule.nextRunAt) > now.getTime()
      )
        return schedule;
      const nextRunAt = advanceNextRunAtPast(
        schedule.cadence,
        new Date(schedule.nextRunAt),
        now,
      ).toISOString();
      this.logger.info(
        { scheduleId, scheduledFor: schedule.nextRunAt },
        "Skipped scheduled slot while the plan session was occupied",
      );
      return { ...schedule, nextRunAt, updatedAt: now.toISOString() };
    });
  }

  private async completeScheduleIfDue(scheduleId: string, now: Date): Promise<void> {
    await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.status !== "active" ||
        !schedule.nextRunAt ||
        !shouldCompleteSchedule(schedule, now)
      ) {
        return schedule;
      }
      return completeSchedule(schedule, now);
    });
  }

  private async recoverInterruptedRuns(): Promise<void> {
    const schedules = await this.store.list();
    const now = this.now();
    await Promise.all(
      schedules.map((schedule) => this.recoverInterruptedSchedule(schedule.id, now)),
    );
  }

  private async recoverInterruptedSchedule(scheduleId: string, now: Date): Promise<void> {
    const recovered = await this.store.update(scheduleId, (current) => {
      let updated = { ...current };
      let dirty = false;

      const interrupted = updated.runs.some((run) => run.status === "running");
      const target = updated.target;
      if (interrupted) {
        const runs = updated.runs.map((run): PersistedScheduleRun => {
          if (run.status !== "running") return run;
          const shouldArchive =
            target.type === "new-agent" &&
            run.sessionGeneration === undefined &&
            run.workspaceId &&
            shouldArchiveScheduleRunWorkspace({
              agentId: run.agentId,
              archiveOnFinish: run.archiveOnFinish ?? target.config.archiveOnFinish,
            });
          return {
            ...run,
            status: "failed",
            endedAt: now.toISOString(),
            error: "Daemon restarted before the scheduled run completed",
            ...(shouldArchive ? { archive: { state: "pending" } } : {}),
          };
        });
        updated = { ...updated, runs };
        dirty = true;
      }

      if ((updated.status === "active" || interrupted) && shouldCompleteSchedule(updated, now)) {
        return completeSchedule(updated, now);
      }

      if (
        updated.status === "active" &&
        updated.nextRunAt &&
        new Date(updated.nextRunAt).getTime() <= now.getTime()
      ) {
        let nextRunAt = computeNextRunAt(updated.cadence, new Date(updated.nextRunAt));
        while (nextRunAt.getTime() <= now.getTime()) {
          nextRunAt = computeNextRunAt(updated.cadence, nextRunAt);
        }
        updated = { ...updated, nextRunAt: nextRunAt.toISOString() };
        dirty = true;
      }

      if (dirty) {
        return { ...updated, updatedAt: now.toISOString() };
      }
      return current;
    });
    for (const run of recovered?.runs ?? []) {
      if (run.archive?.state === "pending") await this.archiveFinishedRun(scheduleId, run.id);
    }
  }

  // Orphaned agent-target schedules (agent deleted while the daemon was down, or
  // archived before completeForAgent existed) can never fire successfully. Complete
  // them on startup so they stop ticking and surface as ended in the UI.
  private async sweepOrphanedSchedules(): Promise<void> {
    const now = this.now();
    const schedules = await this.store.list();
    await Promise.all(schedules.map((schedule) => this.sweepOrphanedSchedule(schedule.id, now)));
  }

  private async sweepOrphanedSchedule(scheduleId: string, now: Date): Promise<void> {
    await this.store.update(scheduleId, async (schedule) => {
      if (schedule.target.type !== "agent" || schedule.status === "completed") {
        return schedule;
      }
      const record = await this.agentStorage.get(schedule.target.agentId);
      if (record && !record.archivedAt) {
        return schedule;
      }
      return completeSchedule(schedule, now);
    });
  }

  private async claimRun(
    scheduleId: string,
    options: { manual: boolean; now?: Date; callerAgentId?: string; workbench?: boolean },
  ): Promise<{ schedule: StoredSchedule; runId: string; manual: boolean } | null> {
    if (this.runningScheduleIds.has(scheduleId) || this.pendingRunOutcomes.has(scheduleId)) {
      if (options.manual) {
        throw new ScheduleStateConflictError(`Schedule ${scheduleId} is already running`);
      }
      return null;
    }
    // Reserve before store I/O because a persisted running row may outlive a failed write.
    this.runningScheduleIds.add(scheduleId);
    let claimed = false;
    try {
      const now = options.now ?? this.now();
      if (!options.manual) {
        const due = await this.claimDueRun(scheduleId, now);
        claimed = due !== null;
        return due ? { ...due, manual: false } : null;
      }

      const runId = randomUUID();
      const updated = await this.store.update(scheduleId, async (schedule) => {
        if (options.workbench) requireWorkbenchSchedule(schedule, scheduleId);
        await this.assertScheduleTarget(schedule.target);
        await this.assertScheduleCaller(schedule.target, options.callerAgentId);
        if (schedule.status === "completed") {
          throw new ScheduleStateConflictError(`Schedule ${scheduleId} is already completed`);
        }
        const run = this.createRunningRun(schedule, runId, now, now.toISOString());
        return {
          ...schedule,
          updatedAt: run.startedAt,
          runs: [...schedule.runs, run],
        };
      });
      const schedule = requireSchedule(updated, scheduleId);
      claimed = true;
      return { schedule, runId, manual: true };
    } finally {
      if (!claimed) this.runningScheduleIds.delete(scheduleId);
    }
  }

  private async executeClaimedRun({
    schedule,
    runId,
    manual,
  }: {
    schedule: StoredSchedule;
    runId: string;
    manual: boolean;
  }): Promise<void> {
    if (usesReusableSession(schedule.target)) {
      this.activeReusableRuns.set(schedule.id, { runId, canceled: false, terminal: false });
    }
    try {
      let result: ScheduleExecutionResult;
      try {
        if (!manual) await this.assertScheduleTarget(schedule.target);
        result = await this.runner(schedule, runId);
      } catch (error) {
        await this.saveRunOutcome({
          scheduleId: schedule.id,
          runId,
          endedAt: this.now(),
          status: "failed",
          agentId: null,
          output: null,
          error: error instanceof Error ? error.message : String(error),
          targetGone: error instanceof ScheduleTargetGoneError,
          targetBlocked:
            error instanceof MainControlScheduleTargetError ||
            error instanceof ScheduleSessionUnavailableError,
          manual,
        });
        return;
      }

      await this.saveRunOutcome({
        scheduleId: schedule.id,
        runId,
        endedAt: this.now(),
        status: "succeeded",
        agentId: result.agentId,
        output: result.output,
        finalAssistantText: result.finalAssistantText,
        error: null,
        targetGone: false,
        manual,
      });
    } finally {
      this.activeReusableRuns.delete(schedule.id);
      this.runningScheduleIds.delete(schedule.id);
    }
  }

  private async saveRunOutcome(outcome: ScheduleRunOutcome): Promise<void> {
    // A claimed final slot has no nextRunAt. Keep its result retryable independently of cadence.
    this.pendingRunOutcomes.set(outcome.scheduleId, outcome);
    await this.settleRunOutcome(outcome);
  }

  private async settleRunOutcome(outcome: ScheduleRunOutcome): Promise<void> {
    await this.finishRun(outcome);
    await this.archiveFinishedRun(outcome.scheduleId, outcome.runId);
    this.pendingRunOutcomes.delete(outcome.scheduleId);
  }

  private async retryPendingRunOutcomes(): Promise<void> {
    for (const [scheduleId, outcome] of this.pendingRunOutcomes) {
      if (this.runningScheduleIds.has(scheduleId)) continue;
      this.runningScheduleIds.add(scheduleId);
      try {
        await this.settleRunOutcome(outcome);
      } catch (error) {
        this.logger.debug(
          { err: error, scheduleId, runId: outcome.runId },
          "Run outcome still pending",
        );
      } finally {
        this.runningScheduleIds.delete(scheduleId);
      }
    }
  }

  private createRunningRun(
    schedule: StoredSchedule,
    runId: string,
    now: Date,
    scheduledFor: string,
  ): PersistedScheduleRun {
    return {
      id: runId,
      scheduledFor,
      startedAt: now.toISOString(),
      endedAt: null,
      status: "running",
      agentId: null,
      output: null,
      error: null,
      ...(isWorkbenchSchedule(schedule) ? { unread: true } : {}),
      ...(schedule.target.type === "new-agent" && !usesReusableSession(schedule.target)
        ? {
            finalAssistantText: null,
            archiveOnFinish: schedule.target.config.archiveOnFinish ?? true,
          }
        : {}),
    };
  }

  private async claimDueRun(
    scheduleId: string,
    now: Date,
  ): Promise<{ schedule: StoredSchedule; runId: string } | null> {
    let claimed: { schedule: StoredSchedule; runId: string } | null = null;
    await this.store.update(scheduleId, (schedule) => {
      if (
        schedule.status !== "active" ||
        !schedule.nextRunAt ||
        shouldCompleteSchedule(schedule, now) ||
        new Date(schedule.nextRunAt).getTime() > now.getTime()
      ) {
        return schedule;
      }

      const scheduledFor = schedule.nextRunAt;
      const isFinalRun =
        schedule.maxRuns !== null && countCompletedRuns(schedule) + 1 >= schedule.maxRuns;
      const nextRunAt = isFinalRun
        ? null
        : advanceNextRunAtPast(
            schedule.cadence,
            computeNextRunAt(schedule.cadence, new Date(scheduledFor)),
            now,
          ).toISOString();

      // Claim the due slot and advance its cursor in the same serialized update.
      // A tick can hold a stale list while another tick finishes this schedule.
      const runId = randomUUID();
      const runningRun = this.createRunningRun(schedule, runId, now, scheduledFor);
      const updated: StoredSchedule = {
        ...schedule,
        nextRunAt,
        updatedAt: now.toISOString(),
        runs: [...schedule.runs, runningRun],
      };
      claimed = { schedule: updated, runId };
      return updated;
    });
    return claimed;
  }

  private async finishRun(params: ScheduleRunOutcome): Promise<void> {
    // A Stop can delete the schedule while its already launched turn is still running.
    await this.store.update(params.scheduleId, (schedule) => {
      if (!schedule.runs.some((run) => run.id === params.runId && run.status === "running")) {
        return schedule;
      }
      const now = this.now();
      const endedAt = params.endedAt.toISOString();
      const completedRuns = schedule.runs.map((run): PersistedScheduleRun => {
        if (run.id !== params.runId) return run;
        const agentId = params.agentId ?? run.agentId;
        const shouldArchive =
          schedule.target.type === "new-agent" &&
          run.sessionGeneration === undefined &&
          run.workspaceId &&
          shouldArchiveScheduleRunWorkspace({ agentId, archiveOnFinish: run.archiveOnFinish });
        return {
          ...run,
          status: params.status,
          endedAt,
          agentId,
          output: params.output,
          ...(params.finalAssistantText !== undefined
            ? { finalAssistantText: params.finalAssistantText }
            : {}),
          error: params.error,
          ...(shouldArchive ? { archive: { state: "pending" } } : {}),
        };
      });
      let updated: StoredSchedule = {
        ...schedule,
        runs: completedRuns,
        lastRunAt: endedAt,
        updatedAt: now.toISOString(),
      };

      if (params.targetGone) {
        // The target is permanently gone; retrying only burns the schedule down to
        // its expiry, so complete it now regardless of manual/scheduled origin.
        updated = completeSchedule(updated, now);
      } else if (updated.status === "completed") {
        // Completed concurrently (e.g. the target agent was archived mid-run);
        // record the run outcome but leave the schedule terminal — don't advance.
      } else if (params.targetBlocked && updated.status === "active") {
        // Keep the legacy record and its error visible without retrying on every slot.
        updated = { ...updated, status: "paused", nextRunAt: null, pausedAt: now.toISOString() };
      } else if (params.manual) {
        // Manual one-shot runs do not advance the cadence or recompute completion.
      } else if (shouldCompleteSchedule(updated, now)) {
        updated = completeSchedule(updated, now);
      } else if (updated.status === "paused") {
        updated = {
          ...updated,
          nextRunAt: null,
        };
      } else {
        // A final slot has no successor until its run limit is raised or cleared.
        // Every runner invocation has a recorded run with this id.
        const finishedRun = completedRuns.find((run) => run.id === params.runId)!;
        const nextRunAt = updated.nextRunAt
          ? new Date(updated.nextRunAt)
          : computeNextRunAt(updated.cadence, new Date(finishedRun.scheduledFor));
        // Move an overdue cursor past a long run without advancing a future one twice.
        updated = {
          ...updated,
          nextRunAt: advanceNextRunAtPast(updated.cadence, nextRunAt, params.endedAt).toISOString(),
        };
      }

      return updated;
    });
  }

  private async archiveFinishedRun(scheduleId: string, runId: string): Promise<void> {
    // Keep the pending check and the archive side effect in the same update as deletion.
    await this.store.update(scheduleId, async (schedule) => {
      const run = schedule.runs.find((candidate) => candidate.id === runId);
      if (run?.archive?.state !== "pending" || !run.workspaceId) return schedule;

      const workspaceId = run.workspaceId;
      let archive: NonNullable<PersistedScheduleRun["archive"]> = { state: "archived" };
      try {
        const workspace = await this.getWorkspace(workspaceId);
        // Recover a previous archive that finished before its outcome was saved.
        if (!workspace?.archivedAt) await this.archiveWorkspace(workspaceId);
      } catch (error) {
        archive = {
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
        };
        this.logger.warn(
          { err: error, agentId: run.agentId, workspaceId, scheduleId, runId },
          "Failed to archive scheduled workspace",
        );
      }
      return {
        ...schedule,
        runs: schedule.runs.map((candidate) =>
          candidate.id === runId ? { ...candidate, archive } : candidate,
        ),
      };
    });
  }

  private async recordRunWorkspace(params: {
    scheduleId: string;
    runId: string;
    workspaceId: string;
    agentId: string | null;
  }): Promise<void> {
    // Once claimed, execution continues independently of deletion of its plan.
    await this.store.update(params.scheduleId, (schedule) => ({
      ...schedule,
      updatedAt: this.now().toISOString(),
      runs: schedule.runs.map((run) =>
        run.id === params.runId && run.status === "running"
          ? {
              ...run,
              workspaceId: params.workspaceId,
              agentId: params.agentId,
            }
          : run,
      ),
    }));
  }

  private async executeSchedule(
    schedule: StoredSchedule,
    runId: string,
  ): Promise<ScheduleExecutionResult> {
    if (schedule.target.type === "agent") {
      const wrappedPrompt = formatSystemNotificationPrompt(buildScheduleFireBody(schedule, runId));
      const record = await this.agentStorage.get(schedule.target.agentId);
      if (!record) {
        throw new ScheduleTargetGoneError(`Agent ${schedule.target.agentId} no longer exists`);
      }
      if (record.archivedAt) {
        throw new ScheduleTargetGoneError(`Agent ${schedule.target.agentId} is archived`);
      }

      const agent = await ensureAgentLoaded(schedule.target.agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.logger,
      });
      if (isMainControlAgentLabels(agent.labels)) {
        throw new MainControlScheduleTargetError();
      }
      if (this.agentManager.hasInFlightRun(agent.id)) {
        throw new Error(`Agent ${agent.id} already has an active run`);
      }
      await startAgentRun(this.agentManager, agent.id, wrappedPrompt, this.logger, {
        replaceRunning: true,
        activeTurnBehavior: "steer",
      });
      const waitResult = await this.agentManager.waitForAgentEvent(agent.id, {
        waitForActive: true,
      });
      if (waitResult.permission) {
        throw new Error(`Scheduled agent ${agent.id} is waiting for permission`);
      }
      if (waitResult.status === "error") {
        throw new Error(waitResult.lastMessage ?? `Scheduled agent ${agent.id} failed`);
      }
      return {
        agentId: agent.id,
        output: buildRunOutput({
          output: null,
          timelineText: "",
          finalText: waitResult.lastMessage ?? "",
        }),
      };
    }

    const { config } = schedule.target;
    await this.assertNewAgentCwdDirectory(config.cwd);
    if (config.executionMode === "reuse-session") {
      return this.executeReusableSchedule(schedule, runId, config);
    }
    const workspace = await this.createScheduleRunWorkspace(config, schedule.prompt);
    await this.recordRunWorkspace({
      scheduleId: schedule.id,
      runId,
      workspaceId: workspace.workspaceId,
      agentId: null,
    });
    const runConfig = { ...config, cwd: workspace.cwd };
    // The schedule caller is recorded for policy checks only. Each run owns its workspace.
    const created = await this.createAgent({
      kind: "mcp",
      provider: formatScheduleProviderModel(runConfig),
      config: buildScheduleAgentConfig(runConfig),
      cwd: workspace.cwd,
      workspaceId: workspace.workspaceId,
      title: resolveScheduleAgentTitle(config, schedule.prompt),
      labels: {
        "paseo.schedule-id": schedule.id,
        "paseo.schedule-run": runId,
      },
      mode: config.modeId,
      thinking: config.thinkingOptionId,
      unattended: true,
      promptFailure: "return-error",
      notifyOnFinish: false,
    });
    const agentId = created.snapshot.id;
    await this.recordRunWorkspace({
      scheduleId: schedule.id,
      runId,
      workspaceId: workspace.workspaceId,
      agentId,
    });
    if (created.initialPromptError) {
      throw created.initialPromptError;
    }
    const result = await this.agentManager.runAgent(agentId, schedule.prompt);
    const waitResult = await this.agentManager.waitForAgentEvent(agentId, {
      waitForActive: true,
    });
    if (result.canceled) {
      throw new Error(`Scheduled agent ${agentId} was canceled`);
    }
    if (waitResult.permission) {
      throw new Error(`Scheduled agent ${agentId} is waiting for permission`);
    }
    if (waitResult.status === "error") {
      throw new Error(waitResult.lastMessage ?? `Scheduled agent ${agentId} failed`);
    }
    const timelineText = curateAgentActivity(result.timeline);
    return {
      agentId,
      finalAssistantText: result.finalText.trim() ? result.finalText : null,
      output: buildRunOutput({
        output: waitResult.lastMessage ?? null,
        timelineText,
        finalText: result.finalText,
      }),
    };
  }

  private async applyReusableSessionFailover(
    agentId: string,
    currentFirstPromptSwitchId: string | null,
  ): Promise<{ probeId?: string; firstPromptSwitchId: string | null }> {
    const applyRouting = this.agentManager.applyFailoverRoutingForDispatch;
    if (!this.agentManager.getProviderFailover?.() || !applyRouting) {
      return { firstPromptSwitchId: currentFirstPromptSwitchId };
    }
    const routing = await applyRouting.call(this.agentManager, agentId, {
      failoverDispatchContext: { requireSessionPersistence: true, unattended: true },
    });
    if (!routing.switched) {
      return { probeId: routing.probeId, firstPromptSwitchId: currentFirstPromptSwitchId };
    }
    const latestAfterSwitch = await this.agentStorage.get(agentId);
    return {
      probeId: routing.probeId,
      firstPromptSwitchId: latestAfterSwitch
        ? awaitingClaudeFirstPromptSwitchId(latestAfterSwitch)
        : null,
    };
  }

  private async prepareExistingReusableSession(reusableAgent: {
    id: string;
    firstPromptSwitchId: string | null;
  }): Promise<{ agentId: string; firstPromptSwitchId: string | null; failoverProbeId?: string }> {
    const agentId = reusableAgent.id;
    const failoverResult = await this.applyReusableSessionFailover(
      agentId,
      reusableAgent.firstPromptSwitchId,
    );
    try {
      await ensureAgentLoaded(agentId, {
        agentManager: this.agentManager,
        agentStorage: this.agentStorage,
        logger: this.logger,
      });
    } catch (error) {
      if (failoverResult.probeId) {
        this.agentManager.getProviderFailover?.()?.releaseProbe(failoverResult.probeId);
      }
      throw new ScheduleSessionUnavailableError("The plan's session could not be resumed", {
        cause: error,
      });
    }
    return {
      agentId,
      firstPromptSwitchId: failoverResult.firstPromptSwitchId,
      failoverProbeId: failoverResult.probeId,
    };
  }

  private async createNewReusableSession(params: {
    config: ReusableScheduleTarget["config"];
    cwd: string;
    workspaceId: string;
    prompt: string;
    labels: Record<string, string>;
  }): Promise<{ agentId: string; firstPromptSwitchId: string | null; failoverProbeId?: string }> {
    const runConfig = { ...params.config, cwd: params.cwd };
    const created = await this.createAgent({
      kind: "mcp",
      provider: formatScheduleProviderModel(runConfig),
      config: buildScheduleAgentConfig(runConfig),
      cwd: params.cwd,
      workspaceId: params.workspaceId,
      title: resolveScheduleAgentTitle(params.config, params.prompt),
      labels: params.labels,
      mode: params.config.modeId,
      thinking: params.config.thinkingOptionId,
      unattended: true,
      requireSessionPersistence: true,
      preserveProbeForDeferredPrompt: true,
      promptFailure: "return-error",
      notifyOnFinish: false,
    });
    const releaseIfCreatedProbe = () => {
      if (created.failoverProbeId) {
        this.agentManager.getProviderFailover?.()?.releaseProbe(created.failoverProbeId);
      }
    };
    if (!created.snapshot.capabilities.supportsSessionPersistence) {
      releaseIfCreatedProbe();
      throw new ScheduleSessionUnavailableError(
        "The selected model service cannot resume sessions",
      );
    }
    if (created.initialPromptError) {
      releaseIfCreatedProbe();
      throw created.initialPromptError;
    }
    return {
      agentId: created.snapshot.id,
      firstPromptSwitchId: null,
      failoverProbeId: created.failoverProbeId,
    };
  }

  private async executeReusableSchedule(
    schedule: StoredSchedule,
    runId: string,
    config: ReusableScheduleTarget["config"],
  ): Promise<ScheduleExecutionResult> {
    const { id: scheduleId, prompt } = schedule;
    const active = this.activeReusableRuns.get(scheduleId)!;
    if (active.canceled) throw new Error("Scheduled run canceled");
    const session = await this.reserveReusableSession(scheduleId, runId, config, prompt);

    const labels = {
      "paseo.schedule-id": scheduleId,
      "paseo.schedule-generation": String(session.generation),
    };
    const reservedWorkspaceId = session.workspaceId;
    let workspace = await this.getWorkspace(reservedWorkspaceId);
    if (!workspace && !session.agentId) {
      workspace = await this.createDirectoryWorkspace({
        cwd: config.cwd,
        firstAgentContext: { prompt },
        schedule: { id: scheduleId, workspaceId: reservedWorkspaceId },
      });
    }
    if (
      !workspace ||
      workspace.archivedAt ||
      workspace.metadata?.["paseo.schedule-id"] !== scheduleId
    ) {
      throw new ScheduleSessionUnavailableError(
        "The plan's session workspace is unavailable. Reset the plan's execution mode to start a new session.",
      );
    }
    const { workspaceId } = workspace;
    await this.assertWorkspaceAutomationAllowed?.(workspaceId);

    const reusableAgent = await this.findReusableSessionAgent(session.agentId, workspaceId, labels);
    const prepared = reusableAgent
      ? await this.prepareExistingReusableSession(reusableAgent)
      : await this.createNewReusableSession({
          config,
          cwd: workspace.cwd,
          workspaceId,
          prompt,
          labels,
        });
    const { agentId, firstPromptSwitchId, failoverProbeId } = prepared;
    try {
      await this.recordReusableSession(scheduleId, runId, { workspaceId, agentId });
      if (active.canceled) throw new Error("Scheduled run canceled");
      if (firstPromptSwitchId) {
        return await this.streamReusableScheduleRun(
          scheduleId,
          active,
          agentId,
          prompt,
          {
            admitScheduledSession(latest) {
              if (active.canceled) throw new Error("Scheduled run canceled");
              if (
                !latest ||
                !matchesReusableSessionBinding(latest, workspaceId, labels) ||
                awaitingClaudeFirstPromptSwitchId(latest) !== firstPromptSwitchId
              ) {
                throw unavailableReusableSession();
              }
              active.agentId = agentId;
            },
          },
          failoverProbeId,
        );
      }
      active.agentId = agentId;
      return await this.streamReusableScheduleRun(
        scheduleId,
        active,
        agentId,
        prompt,
        undefined,
        failoverProbeId,
      );
    } finally {
      if (failoverProbeId) {
        this.agentManager.getProviderFailover?.()?.releaseProbe(failoverProbeId);
      }
    }
  }

  private async findReusableSessionAgent(
    agentId: string | undefined,
    workspaceId: string,
    labels: Record<string, string>,
  ) {
    const scheduleId = labels["paseo.schedule-id"];
    // A crash after agent creation can leave a durable agent before the schedule binding is saved.
    const record = agentId
      ? await this.agentStorage.get(agentId)
      : (await this.agentStorage.listByWorkspace(workspaceId)).find(
          (agent) =>
            agent.labels?.["paseo.schedule-id"] === scheduleId &&
            agent.labels["paseo.schedule-generation"] === labels["paseo.schedule-generation"],
        );
    if (!agentId && !record) return null;
    if (record && matchesReusableSessionBinding(record, workspaceId, labels)) {
      const firstPromptSwitchId = awaitingClaudeFirstPromptSwitchId(record);
      if (record.persistence || firstPromptSwitchId) return { id: record.id, firstPromptSwitchId };
    }
    throw unavailableReusableSession();
  }

  private async reserveReusableSession(
    scheduleId: string,
    runId: string,
    config: ReusableScheduleTarget["config"],
    prompt: string,
  ) {
    const configKey = reusableSessionConfigKey(config);
    const reserved = await this.store.update(scheduleId, (current) => {
      const previous = current.executionSession;
      const session =
        previous?.configKey === configKey
          ? previous
          : {
              generation: (previous?.generation ?? 0) + 1,
              configKey,
              workspaceId: generateWorkspaceId(),
            };
      return {
        ...current,
        executionSession: session,
        runs: current.runs.map((run) =>
          run.id === runId
            ? {
                ...run,
                sessionGeneration: session.generation,
                workspaceId: session.workspaceId,
                agentId: session.agentId ?? null,
                timelineText: `Prompt: ${prompt}`,
              }
            : run,
        ),
      };
    });
    const session = reserved?.executionSession;
    if (!session) throw new ScheduleNotFoundError(scheduleId);

    return session;
  }

  private async recordReusableSession(
    scheduleId: string,
    runId: string,
    binding: { workspaceId: string; agentId?: string },
  ): Promise<void> {
    const saved = await this.store.update(scheduleId, (schedule) => ({
      ...schedule,
      executionSession: { ...schedule.executionSession!, ...binding },
      runs: schedule.runs.map((run) =>
        run.id === runId
          ? { ...run, workspaceId: binding.workspaceId, agentId: binding.agentId ?? run.agentId }
          : run,
      ),
    }));
    if (!saved) throw new ScheduleNotFoundError(scheduleId);
  }

  private async streamReusableScheduleRun(
    scheduleId: string,
    active: ActiveReusableRun,
    agentId: string,
    prompt: string,
    admission?: ReusableSessionAdmission,
    failoverProbeId?: string,
  ): Promise<ScheduleExecutionResult> {
    const { runId } = active;
    const process = new Map([["prompt", `Prompt: ${prompt}`]]);
    let finalAssistantText: string | null = null;
    let providerTurnId: string | undefined;
    let terminal: "completed" | "failed" | "canceled" | undefined;
    let error: string | undefined;
    let permissionStop: Promise<unknown> | undefined;
    const saveProcess = () =>
      this.store.update(scheduleId, (schedule) => ({
        ...schedule,
        runs: schedule.runs.map((run) =>
          run.id === runId
            ? { ...run, providerTurnId, timelineText: [...process.values()].join("\n\n") }
            : run,
        ),
      }));
    try {
      for await (const event of this.agentManager.streamAgent(agentId, prompt, {
        clientMessageId: runId,
        idleOnly: true,
        skipFailoverRouting: true,
        failoverProbeId,
        ...admission,
      })) {
        if (event.type === "turn_started") {
          providerTurnId = event.turnId;
          await saveProcess();
        } else if (
          providerTurnId &&
          "turnId" in event &&
          event.turnId &&
          event.turnId !== providerTurnId
        ) {
          continue;
        }
        if (event.type === "timeline") {
          const { item } = event;
          const text = formatScheduleProcessItem(item);
          if (!text) continue;
          process.set(scheduleProcessItemKey(item, process.size), text);
          if (item.type === "assistant_message") finalAssistantText = item.text;
          await saveProcess();
        } else if (event.type === "permission_requested") {
          error = "The scheduled run needs permission";
          process.set("permission", error);
          await saveProcess();
          permissionStop ??= this.agentManager.cancelAgentRun(agentId).catch((cause) => {
            this.logger.warn(
              { err: cause, scheduleId, runId },
              "Could not stop scheduled run awaiting permission",
            );
          });
        } else if (event.type === "turn_completed") {
          terminal = "completed";
        } else if (event.type === "turn_failed") {
          terminal = "failed";
          error ??= event.error;
        } else if (event.type === "turn_canceled") {
          terminal = "canceled";
          error ??= "Scheduled run canceled";
        }
      }
    } finally {
      active.terminal = true;
      await permissionStop;
    }
    if (error || terminal !== "completed")
      throw new Error(error ?? "The scheduled run ended without a terminal event");
    return { agentId, output: finalAssistantText, finalAssistantText };
  }

  private async createScheduleRunWorkspace(
    config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
    prompt: string,
  ): Promise<PersistedWorkspaceRecord> {
    const firstAgentContext = { prompt };
    switch (config.isolation ?? "local") {
      case "local":
        return this.createDirectoryWorkspace({ cwd: config.cwd, firstAgentContext });
      case "worktree":
        return (await this.createPaseoWorktreeWorkspace({ cwd: config.cwd, firstAgentContext }))
          .workspace;
    }
  }

  private async assertNewAgentCwdDirectory(cwd: string): Promise<void> {
    try {
      const stats = await stat(cwd);
      if (!stats.isDirectory()) {
        throw new ScheduleTargetGoneError(`Working directory ${cwd} is not a directory`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new ScheduleTargetGoneError(`Working directory ${cwd} no longer exists`);
      }
      throw error;
    }
  }
}

function buildScheduleAgentConfig(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
): AgentSessionConfig {
  return {
    provider: config.provider,
    cwd: config.cwd,
    modeId: config.modeId,
    model: config.model,
    thinkingOptionId: config.thinkingOptionId,
    title: config.title,
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01.
    providerOptions: foldFeatureValues(config).providerOptions,
    systemPrompt: config.systemPrompt,
    mcpServers: config.mcpServers as AgentSessionConfig["mcpServers"],
  };
}

function resolveScheduleAgentTitle(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
  prompt: string,
): string {
  return (
    resolveCreateAgentTitles({
      configTitle: config.title,
      initialPrompt: prompt,
    }).provisionalTitle ?? ""
  );
}

function formatScheduleProviderModel(
  config: Extract<ScheduleTarget, { type: "new-agent" }>["config"],
): string {
  return formatProviderModel(config.provider, config.model);
}

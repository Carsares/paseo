import { z } from "zod";
import { AgentProviderSchema } from "../provider-manifest.js";

export const ScheduleStatusSchema = z.enum(["active", "paused", "completed"]);
export type ScheduleStatus = z.infer<typeof ScheduleStatusSchema>;

export const ScheduleCadenceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("every"),
    everyMs: z.number().int().positive(),
  }),
  z.object({
    type: z.literal("cron"),
    expression: z.string().trim().min(1),
    timezone: z.string().trim().min(1).optional(),
  }),
]);
export type ScheduleCadence = z.infer<typeof ScheduleCadenceSchema>;

export const ScheduleTargetSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("agent"),
    agentId: z.guid(),
  }),
  z.object({
    type: z.literal("new-agent"),
    config: z.object({
      provider: AgentProviderSchema,
      cwd: z.string().trim().min(1),
      modeId: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1).optional(),
      thinkingOptionId: z.string().trim().min(1).optional(),
      archiveOnFinish: z.boolean().optional(),
      isolation: z.enum(["local", "worktree"]).optional(),
      executionMode: z.enum(["new-session", "reuse-session"]).optional(),
      title: z.string().trim().min(1).nullable().optional(),
      providerOptions: z.record(z.string(), z.unknown()).optional(),
      // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. Folded into providerOptions.
      featureValues: z.record(z.string(), z.unknown()).optional(),
      systemPrompt: z.string().optional(),
      mcpServers: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
]);
export type ScheduleTarget = z.infer<typeof ScheduleTargetSchema>;

export const ScheduleRunSchema = z.object({
  id: z.string(),
  scheduledFor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  status: z.enum(["running", "succeeded", "failed"]),
  agentId: z.guid().nullable(),
  workspaceId: z.string().nullable().optional(),
  output: z.string().nullable(),
  error: z.string().nullable(),
});
export type ScheduleRun = z.infer<typeof ScheduleRunSchema>;

export const StoredScheduleSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  prompt: z.string().min(1),
  cadence: ScheduleCadenceSchema,
  target: ScheduleTargetSchema,
  status: ScheduleStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  nextRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  pausedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  maxRuns: z.number().int().positive().nullable(),
  runs: z.array(ScheduleRunSchema),
});
export type StoredSchedule = z.infer<typeof StoredScheduleSchema>;

export const ScheduleSummarySchema = StoredScheduleSchema.omit({
  runs: true,
});
export type ScheduleSummary = z.infer<typeof ScheduleSummarySchema>;

export const ScheduleWorkbenchCursorSchema = z.object({
  startedAt: z.string().max(64),
  runId: z.string().max(128),
});
export type ScheduleWorkbenchCursor = z.infer<typeof ScheduleWorkbenchCursorSchema>;

export const ScheduleRunWorkspaceSchema = z.object({
  workspaceId: z.string().nullable(),
  agentId: z.guid().nullable(),
  state: z.enum(["active", "archived", "missing", "uncreated"]),
});
export type ScheduleRunWorkspace = z.infer<typeof ScheduleRunWorkspaceSchema>;

export const ScheduleRunArchiveSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("archived") }),
  z.object({ state: z.literal("failed"), error: z.string() }),
]);

export const ScheduleWorkbenchRunSchema = ScheduleRunSchema.omit({
  id: true,
  agentId: true,
  workspaceId: true,
  output: true,
}).extend({
  runId: z.string(),
  durationMs: z.number().nonnegative(),
  summary: z.string().nullable(),
  workspace: ScheduleRunWorkspaceSchema,
  archive: ScheduleRunArchiveSchema.nullable(),
  sessionGeneration: z.number().int().positive().optional(),
  unread: z.boolean().optional(),
});
export type ScheduleWorkbenchRun = z.infer<typeof ScheduleWorkbenchRunSchema>;

export const ScheduleWorkbenchPlanSchema = ScheduleSummarySchema.extend({
  target: ScheduleTargetSchema.options[1],
  runCount: z.number().int().nonnegative(),
  succeededRunCount: z.number().int().nonnegative(),
  recentRuns: z.array(ScheduleWorkbenchRunSchema),
});
export type ScheduleWorkbenchPlan = z.infer<typeof ScheduleWorkbenchPlanSchema>;

export const ScheduleRunResultSchema = z.object({
  state: z.enum(["running", "empty", "available"]),
  source: z.enum(["final_assistant", "legacy_output"]).nullable(),
  text: z.string().nullable(),
  totalBytes: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type ScheduleRunResult = z.infer<typeof ScheduleRunResultSchema>;

export interface CreateScheduleInput {
  name?: string | null;
  prompt: string;
  cadence: ScheduleCadence;
  target: ScheduleTarget;
  maxRuns?: number | null;
  expiresAt?: string | null;
  runOnCreate?: boolean | null;
}

export interface UpdateScheduleNewAgentConfig {
  provider?: string;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  archiveOnFinish?: boolean;
  isolation?: "local" | "worktree";
  executionMode?: "new-session" | "reuse-session";
  cwd?: string;
}

export interface UpdateScheduleInput {
  id: string;
  name?: string | null;
  prompt?: string;
  cadence?: ScheduleCadence;
  newAgentConfig?: UpdateScheduleNewAgentConfig;
  maxRuns?: number | null;
  expiresAt?: string | null;
}

export interface ScheduleExecutionResult {
  agentId: string | null;
  output: string | null;
  finalAssistantText?: string | null;
}

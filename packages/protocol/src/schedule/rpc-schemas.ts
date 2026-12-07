import { z } from "zod";
import {
  ScheduleCadenceSchema,
  ScheduleRunResultSchema,
  ScheduleRunSchema,
  ScheduleSummarySchema,
  StoredScheduleSchema,
  ScheduleTargetSchema,
  ScheduleWorkbenchCursorSchema,
  ScheduleWorkbenchPlanSchema,
  ScheduleWorkbenchRunSchema,
} from "./types.js";

const ScheduleCreateNewAgentConfigSchema = ScheduleTargetSchema.options[1].shape.config;

const ScheduleCreateTargetSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("self"),
    agentId: z.guid(),
  }),
  z.object({
    type: z.literal("agent"),
    agentId: z.guid(),
  }),
  z.object({
    type: z.literal("new-agent"),
    config: ScheduleCreateNewAgentConfigSchema,
  }),
]);

export const ScheduleCreateRequestSchema = z.object({
  type: z.literal("schedule/create"),
  requestId: z.string(),
  prompt: z.string().min(1),
  name: z.string().optional(),
  cadence: ScheduleCadenceSchema,
  target: ScheduleCreateTargetSchema,
  maxRuns: z.number().int().positive().optional(),
  expiresAt: z.string().optional(),
  runOnCreate: z.boolean().optional(),
});

export const ScheduleListRequestSchema = z.object({
  type: z.literal("schedule/list"),
  requestId: z.string(),
});

export const ScheduleInspectRequestSchema = z.object({
  type: z.literal("schedule/inspect"),
  requestId: z.string(),
  scheduleId: z.string(),
});

export const ScheduleLogsRequestSchema = z.object({
  type: z.literal("schedule/logs"),
  requestId: z.string(),
  scheduleId: z.string(),
});

export const SchedulePauseRequestSchema = z.object({
  type: z.literal("schedule/pause"),
  requestId: z.string(),
  scheduleId: z.string(),
});

export const ScheduleResumeRequestSchema = z.object({
  type: z.literal("schedule/resume"),
  requestId: z.string(),
  scheduleId: z.string(),
});

export const ScheduleDeleteRequestSchema = z.object({
  type: z.literal("schedule/delete"),
  requestId: z.string(),
  scheduleId: z.string(),
});

export const ScheduleRunOnceRequestSchema = z.object({
  type: z.literal("schedule/run-once"),
  requestId: z.string(),
  scheduleId: z.string(),
});

const ScheduleUpdateNewAgentConfigSchema = z.object({
  provider: z.string().trim().min(1).optional(),
  model: z.string().trim().min(1).nullable().optional(),
  modeId: z.string().trim().min(1).nullable().optional(),
  thinkingOptionId: z.string().trim().min(1).nullable().optional(),
  archiveOnFinish: z.boolean().optional(),
  executionMode: z.enum(["new-session", "reuse-session"]).optional(),
  isolation: z.enum(["local", "worktree"]).optional(),
  cwd: z.string().trim().min(1).optional(),
});

export const ScheduleUpdateRequestSchema = z.object({
  type: z.literal("schedule/update"),
  requestId: z.string(),
  scheduleId: z.string(),
  name: z.string().nullable().optional(),
  prompt: z.string().min(1).optional(),
  cadence: ScheduleCadenceSchema.optional(),
  newAgentConfig: ScheduleUpdateNewAgentConfigSchema.optional(),
  maxRuns: z.number().int().positive().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
});

export const ScheduleCreateResponseSchema = z.object({
  type: z.literal("schedule/create/response"),
  payload: z.object({
    requestId: z.string(),
    schedule: ScheduleSummarySchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const ScheduleListResponseSchema = z.object({
  type: z.literal("schedule/list/response"),
  payload: z.object({
    requestId: z.string(),
    schedules: z.array(ScheduleSummarySchema),
    error: z.string().nullable(),
  }),
});

export const ScheduleInspectResponseSchema = z.object({
  type: z.literal("schedule/inspect/response"),
  payload: z.object({
    requestId: z.string(),
    schedule: StoredScheduleSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const ScheduleLogsResponseSchema = z.object({
  type: z.literal("schedule/logs/response"),
  payload: z.object({
    requestId: z.string(),
    runs: z.array(ScheduleRunSchema),
    error: z.string().nullable(),
  }),
});

export const SchedulePauseResponseSchema = z.object({
  type: z.literal("schedule/pause/response"),
  payload: z.object({
    requestId: z.string(),
    schedule: ScheduleSummarySchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const ScheduleResumeResponseSchema = z.object({
  type: z.literal("schedule/resume/response"),
  payload: z.object({
    requestId: z.string(),
    schedule: ScheduleSummarySchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const ScheduleDeleteResponseSchema = z.object({
  type: z.literal("schedule/delete/response"),
  payload: z.object({
    requestId: z.string(),
    scheduleId: z.string(),
    error: z.string().nullable(),
  }),
});

export const ScheduleRunOnceResponseSchema = z.object({
  type: z.literal("schedule/run-once/response"),
  payload: z.object({
    requestId: z.string(),
    schedule: StoredScheduleSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const ScheduleUpdateResponseSchema = z.object({
  type: z.literal("schedule/update/response"),
  payload: z.object({
    requestId: z.string(),
    schedule: StoredScheduleSchema.nullable(),
    error: z.string().nullable(),
  }),
});

const workbenchRequestId = z.string().max(128);
const workbenchScheduleId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const workbenchRunId = z.string().min(1).max(128);

export const ScheduleWorkbenchListPlansRequestSchema = z.object({
  type: z.literal("schedule.workbench.list_plans.request"),
  requestId: workbenchRequestId,
});
export const ScheduleWorkbenchListRunsRequestSchema = z.object({
  type: z.literal("schedule.workbench.list_runs.request"),
  requestId: workbenchRequestId,
  scheduleId: workbenchScheduleId,
  cursor: ScheduleWorkbenchCursorSchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export const ScheduleWorkbenchGetRunResultRequestSchema = z.object({
  type: z.literal("schedule.workbench.get_run_result.request"),
  requestId: workbenchRequestId,
  scheduleId: workbenchScheduleId,
  runId: workbenchRunId,
  offset: z.number().int().nonnegative().optional(),
  view: z.literal("timeline").optional(),
});
export const ScheduleWorkbenchStartRunRequestSchema = z.object({
  type: z.literal("schedule.workbench.start_run.request"),
  requestId: workbenchRequestId,
  scheduleId: workbenchScheduleId,
});
export const ScheduleWorkbenchCancelRunRequestSchema = z.object({
  type: z.literal("schedule.workbench.cancel_run.request"),
  requestId: workbenchRequestId,
  scheduleId: workbenchScheduleId,
  runId: workbenchRunId,
});
export const ScheduleWorkbenchMarkRunReadRequestSchema = z.object({
  type: z.literal("schedule.workbench.mark_run_read.request"),
  requestId: workbenchRequestId,
  scheduleId: workbenchScheduleId,
  runId: workbenchRunId,
});
export const ScheduleWorkbenchUpdatePlanRequestSchema = ScheduleUpdateRequestSchema.extend({
  type: z.literal("schedule.workbench.update_plan.request"),
  requestId: workbenchRequestId,
  scheduleId: workbenchScheduleId,
});

export const ScheduleWorkbenchListPlansResponseSchema = z.object({
  type: z.literal("schedule.workbench.list_plans.response"),
  payload: z.object({
    requestId: z.string(),
    plans: z.array(ScheduleWorkbenchPlanSchema),
  }),
});
export const ScheduleWorkbenchListRunsResponseSchema = z.object({
  type: z.literal("schedule.workbench.list_runs.response"),
  payload: z.object({
    requestId: z.string(),
    runs: z.array(ScheduleWorkbenchRunSchema),
    nextCursor: ScheduleWorkbenchCursorSchema.nullable(),
  }),
});
export const ScheduleWorkbenchGetRunResultResponseSchema = z.object({
  type: z.literal("schedule.workbench.get_run_result.response"),
  payload: z.object({
    requestId: z.string(),
    result: ScheduleRunResultSchema,
  }),
});
export const ScheduleWorkbenchStartRunResponseSchema = z.object({
  type: z.literal("schedule.workbench.start_run.response"),
  payload: z.object({ requestId: z.string(), runId: z.string() }),
});
export const ScheduleWorkbenchCancelRunResponseSchema = z.object({
  type: z.literal("schedule.workbench.cancel_run.response"),
  payload: z.object({ requestId: z.string() }),
});
export const ScheduleWorkbenchMarkRunReadResponseSchema = z.object({
  type: z.literal("schedule.workbench.mark_run_read.response"),
  payload: z.object({ requestId: z.string() }),
});
export const ScheduleWorkbenchUpdatePlanResponseSchema = z.object({
  type: z.literal("schedule.workbench.update_plan.response"),
  payload: z.object({ requestId: z.string(), plan: ScheduleWorkbenchPlanSchema }),
});

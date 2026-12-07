import type pino from "pino";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import {
  ScheduleNotFoundError,
  ScheduleResultOffsetError,
  ScheduleRunNotFoundError,
  ScheduleStateConflictError,
  type ScheduleService,
} from "../../schedule/service.js";

type ScheduleWorkbenchRequest = Extract<
  SessionInboundMessage,
  { type: `schedule.workbench.${string}.request` }
>;

export interface ScheduleSessionHost {
  emit(msg: SessionOutboundMessage): void;
}

export interface ScheduleSessionOptions {
  host: ScheduleSessionHost;
  scheduleService: ScheduleService;
  logger: pino.Logger;
}

export class ScheduleSession {
  private readonly host: ScheduleSessionHost;
  private readonly scheduleService: ScheduleService;
  private readonly logger: pino.Logger;

  constructor(options: ScheduleSessionOptions) {
    this.host = options.host;
    this.scheduleService = options.scheduleService;
    this.logger = options.logger;
  }

  private toScheduleSummary(
    schedule: Awaited<ReturnType<ScheduleService["inspect"]>>,
  ): Extract<
    SessionOutboundMessage,
    { type: "schedule/list/response" }
  >["payload"]["schedules"][number] {
    const { runs: _runs, ...summary } = schedule;
    return summary;
  }

  private emitScheduleRpcError(
    request: Extract<
      SessionInboundMessage,
      {
        type:
          | "schedule/create"
          | "schedule/list"
          | "schedule/inspect"
          | "schedule/logs"
          | "schedule/pause"
          | "schedule/resume"
          | "schedule/delete"
          | "schedule/run-once"
          | "schedule/update";
      }
    >,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.error({ err: error, requestType: request.type }, "Schedule request failed");
    this.host.emit({
      type: "rpc_error",
      payload: {
        requestId: request.requestId,
        requestType: request.type,
        error: message,
        code: "schedule_request_failed",
      },
    });
  }

  async handleScheduleCreateRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/create" }>,
  ): Promise<void> {
    try {
      const target =
        request.target.type === "self"
          ? { type: "agent" as const, agentId: request.target.agentId }
          : request.target;
      const schedule = await this.scheduleService.create({
        prompt: request.prompt,
        name: request.name,
        cadence: request.cadence,
        target,
        maxRuns: request.maxRuns,
        expiresAt: request.expiresAt,
        runOnCreate: request.runOnCreate,
      });
      this.host.emit({
        type: "schedule/create/response",
        payload: {
          requestId: request.requestId,
          schedule: this.toScheduleSummary(schedule),
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleListRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/list" }>,
  ): Promise<void> {
    try {
      const schedules = await this.scheduleService.list();
      this.host.emit({
        type: "schedule/list/response",
        payload: {
          requestId: request.requestId,
          schedules: schedules.map((schedule) => this.toScheduleSummary(schedule)),
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleInspectRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/inspect" }>,
  ): Promise<void> {
    try {
      const schedule = await this.scheduleService.inspect(request.scheduleId);
      this.host.emit({
        type: "schedule/inspect/response",
        payload: {
          requestId: request.requestId,
          schedule,
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleLogsRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/logs" }>,
  ): Promise<void> {
    try {
      const runs = await this.scheduleService.logs(request.scheduleId);
      this.host.emit({
        type: "schedule/logs/response",
        payload: {
          requestId: request.requestId,
          runs,
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleSchedulePauseRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/pause" }>,
  ): Promise<void> {
    try {
      const schedule = await this.scheduleService.pause(request.scheduleId);
      this.host.emit({
        type: "schedule/pause/response",
        payload: {
          requestId: request.requestId,
          schedule: this.toScheduleSummary(schedule),
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleResumeRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/resume" }>,
  ): Promise<void> {
    try {
      const schedule = await this.scheduleService.resume(request.scheduleId);
      this.host.emit({
        type: "schedule/resume/response",
        payload: {
          requestId: request.requestId,
          schedule: this.toScheduleSummary(schedule),
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleDeleteRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/delete" }>,
  ): Promise<void> {
    try {
      await this.scheduleService.delete(request.scheduleId);
      this.host.emit({
        type: "schedule/delete/response",
        payload: {
          requestId: request.requestId,
          scheduleId: request.scheduleId,
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleRunOnceRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/run-once" }>,
  ): Promise<void> {
    try {
      const schedule = await this.scheduleService.runOnce(request.scheduleId);
      this.host.emit({
        type: "schedule/run-once/response",
        payload: {
          requestId: request.requestId,
          schedule,
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleUpdateRequest(
    request: Extract<SessionInboundMessage, { type: "schedule/update" }>,
  ): Promise<void> {
    try {
      const schedule = await this.scheduleService.update({
        id: request.scheduleId,
        ...(request.name !== undefined ? { name: request.name } : {}),
        ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
        ...(request.cadence !== undefined ? { cadence: request.cadence } : {}),
        ...(request.newAgentConfig !== undefined ? { newAgentConfig: request.newAgentConfig } : {}),
        ...(request.maxRuns !== undefined ? { maxRuns: request.maxRuns } : {}),
        ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
      });
      this.host.emit({
        type: "schedule/update/response",
        payload: {
          requestId: request.requestId,
          schedule,
          error: null,
        },
      });
    } catch (error) {
      this.emitScheduleRpcError(request, error);
    }
  }

  async handleScheduleWorkbenchRequest(request: ScheduleWorkbenchRequest): Promise<void> {
    const { requestId } = request;
    try {
      switch (request.type) {
        case "schedule.workbench.list_plans.request":
          this.host.emit({
            type: "schedule.workbench.list_plans.response",
            payload: { requestId, plans: await this.scheduleService.listWorkbenchPlans() },
          });
          break;
        case "schedule.workbench.list_runs.request":
          this.host.emit({
            type: "schedule.workbench.list_runs.response",
            payload: { requestId, ...(await this.scheduleService.listWorkbenchRuns(request)) },
          });
          break;
        case "schedule.workbench.get_run_result.request":
          this.host.emit({
            type: "schedule.workbench.get_run_result.response",
            payload: {
              requestId,
              result: await this.scheduleService.getWorkbenchRunResult(request),
            },
          });
          break;
        case "schedule.workbench.start_run.request":
          this.host.emit({
            type: "schedule.workbench.start_run.response",
            payload: {
              requestId,
              runId: await this.scheduleService.startWorkbenchRun(request.scheduleId),
            },
          });
          break;
        case "schedule.workbench.cancel_run.request":
          await this.scheduleService.cancelWorkbenchRun(request.scheduleId, request.runId);
          this.host.emit({
            type: "schedule.workbench.cancel_run.response",
            payload: { requestId },
          });
          break;
        case "schedule.workbench.mark_run_read.request":
          await this.scheduleService.markWorkbenchRunRead(request);
          this.host.emit({
            type: "schedule.workbench.mark_run_read.response",
            payload: { requestId },
          });
          break;
        case "schedule.workbench.update_plan.request": {
          const { type: _type, requestId: _requestId, scheduleId, ...fields } = request;
          this.host.emit({
            type: "schedule.workbench.update_plan.response",
            payload: {
              requestId,
              plan: await this.scheduleService.updateWorkbenchPlan({ id: scheduleId, ...fields }),
            },
          });
          break;
        }
      }
    } catch (error) {
      let code = "schedule_request_failed";
      if (error instanceof ScheduleNotFoundError || error instanceof ScheduleRunNotFoundError) {
        code = "not_found";
      } else if (error instanceof ScheduleStateConflictError) {
        code = "conflict";
      } else if (error instanceof ScheduleResultOffsetError) {
        code = "invalid_argument";
      } else {
        this.logger.error(
          { err: error, requestType: request.type },
          "Schedule workbench request failed",
        );
      }
      this.host.emit({
        type: "rpc_error",
        payload: {
          requestId,
          requestType: request.type,
          code,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
}

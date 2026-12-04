import { describe, expect, it } from "vitest";
import { SessionInboundMessageSchema } from "../messages.js";
import { validateWSOutboundMessage } from "../validation/ws-outbound.js";
import { ScheduleCreateRequestSchema, ScheduleUpdateRequestSchema } from "./rpc-schemas.js";

describe("schedule RPC schemas", () => {
  it("round-trips new-agent run options on create requests", () => {
    expect(
      ScheduleCreateRequestSchema.parse({
        type: "schedule/create",
        requestId: "request-1",
        prompt: "Run the task",
        cadence: { type: "every", everyMs: 60_000 },
        target: {
          type: "new-agent",
          config: {
            provider: "claude",
            cwd: "/tmp/project",
            thinkingOptionId: "think-hard",
            archiveOnFinish: false,
            isolation: "worktree",
          },
        },
      }),
    ).toEqual({
      type: "schedule/create",
      requestId: "request-1",
      prompt: "Run the task",
      cadence: { type: "every", everyMs: 60_000 },
      target: {
        type: "new-agent",
        config: {
          provider: "claude",
          cwd: "/tmp/project",
          thinkingOptionId: "think-hard",
          archiveOnFinish: false,
          isolation: "worktree",
        },
      },
    });
  });

  it("round-trips new-agent run options on update requests", () => {
    expect(
      ScheduleUpdateRequestSchema.parse({
        type: "schedule/update",
        requestId: "request-1",
        scheduleId: "schedule-1",
        newAgentConfig: {
          thinkingOptionId: "think-hard",
          archiveOnFinish: false,
          isolation: "worktree",
        },
      }),
    ).toEqual({
      type: "schedule/update",
      requestId: "request-1",
      scheduleId: "schedule-1",
      newAgentConfig: {
        thinkingOptionId: "think-hard",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    });
  });

  it("routes the workbench cursor and validates the generated history response", () => {
    const request = {
      type: "schedule.workbench.list_runs.request",
      requestId: "history",
      scheduleId: "abcdef01",
      cursor: { startedAt: "2026-12-04T00:00:00.000Z", runId: "run-1" },
      limit: 2,
    };
    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
    expect(SessionInboundMessageSchema.safeParse({ ...request, limit: 0 }).success).toBe(false);

    const run = {
      ...request.cursor,
      scheduledFor: request.cursor.startedAt,
      endedAt: request.cursor.startedAt,
      status: "succeeded",
      durationMs: 0,
      summary: "report",
      error: null,
      workspace: { state: "archived", agentId: null, workspaceId: "workspace-1" },
      archive: { state: "failed", error: "archive failed" },
    };
    const response = {
      type: "session",
      message: {
        type: "schedule.workbench.list_runs.response",
        payload: { requestId: request.requestId, runs: [run], nextCursor: request.cursor },
      },
    };
    expect(validateWSOutboundMessage(response)).toEqual({ success: true, data: response });
    const badRun = { ...run, workspace: { ...run.workspace, state: "unknown" } };
    expect(
      validateWSOutboundMessage({
        ...response,
        message: { ...response.message, payload: { ...response.message.payload, runs: [badRun] } },
      }).success,
    ).toBe(false);
  });
});

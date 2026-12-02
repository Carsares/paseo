import type { Logger } from "pino";
import type {
  SessionInboundMessage,
  SessionOutboundMessage,
  WorkspaceTaskFileConflict,
  WorkspaceTaskSummary,
} from "@getpaseo/protocol/messages";
import { compareTaskEvents, type TaskEvent } from "./agent/task-ledger/events.js";
import type { WorkspaceTask, WorkspaceTaskLedgerStore } from "./agent/task-ledger/index.js";
import {
  computeWorkspaceTaskFileConflicts,
  isActiveWorkspaceTask,
} from "./agent/task-ledger/touched-files.js";
import { TopicDecisionError } from "./topic-threads/reply-router.js";
import type { WorkspaceRegistry } from "./workspace-registry.js";

type ListRequest = Extract<SessionInboundMessage, { type: "workspace.tasks.list.request" }>;
type ListResponse = Extract<SessionOutboundMessage, { type: "workspace.tasks.list.response" }>;
type SetStatusRequest = Extract<
  SessionInboundMessage,
  { type: "workspace.tasks.set_status.request" }
>;
type SetStatusResponse = Extract<
  SessionOutboundMessage,
  { type: "workspace.tasks.set_status.response" }
>;

function summarizeEvent({ agentId, kind, at, lifecycle }: TaskEvent) {
  return { agentId, kind, at, lifecycle };
}

function findLatestTaskProgress(task: WorkspaceTask): TaskEvent | undefined {
  let latest: TaskEvent | undefined;
  // Reports can lack a lifecycle. Retain their order across daemon restarts and clock changes.
  for (const event of [...(task.events ?? []), ...(task.recentAgentStates ?? [])]) {
    if (!latest || compareTaskEvents(event, latest) > 0) latest = event;
  }
  return latest;
}

export function taskSummary(
  task: WorkspaceTask,
  fileConflicts?: WorkspaceTaskFileConflict[],
): WorkspaceTaskSummary {
  const latest = findLatestTaskProgress(task);
  return {
    taskId: task.taskId,
    title: task.title,
    status: task.status,
    tier: task.tier,
    participants: task.participants.map(({ agentId, serverId, boundBy }) => ({
      agentId,
      serverId,
      boundBy,
    })),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    handoffSummary: task.handoffSummary,
    ...(task.decisionRef && isActiveWorkspaceTask(task) ? { decisionRef: task.decisionRef } : {}),
    blockingQuestion: task.blockingQuestion,
    ...(task.blockingQuestion !== undefined && task.blockingQuestionGeneration !== undefined
      ? { blockingQuestionGeneration: task.blockingQuestionGeneration }
      : {}),
    verificationState: task.closure?.verification?.state,
    recentAgentStates: task.recentAgentStates?.map(summarizeEvent),
    latestProgress: latest ? summarizeEvent(latest) : undefined,
    rootMessageId: task.rootMessageId,
    leadAgentId: task.leadAgentId,
    leadServerId: task.leadServerId,
    conclusionMessageId: task.conclusionMessageId,
    latestReplyPreview: task.latestReplyPreview,
    ...(task.touchedFiles?.length ? { touchedFiles: task.touchedFiles } : {}),
    ...(fileConflicts?.length ? { fileConflicts } : {}),
  };
}

export function summarizeWorkspaceTasks(tasks: readonly WorkspaceTask[]): WorkspaceTaskSummary[] {
  const conflicts = computeWorkspaceTaskFileConflicts(tasks);
  return tasks.toReversed().map((task) => taskSummary(task, conflicts.get(task.taskId)));
}

export async function listWorkspaceTaskSummaries(
  { requestId, workspaceId }: ListRequest,
  {
    workspaceRegistry,
    taskLedger,
    logger,
  }: {
    workspaceRegistry: Pick<WorkspaceRegistry, "get">;
    taskLedger: Pick<WorkspaceTaskLedgerStore, "list">;
    logger: Pick<Logger, "warn">;
  },
): Promise<ListResponse> {
  const reply = (tasks: WorkspaceTaskSummary[], error: string | null): ListResponse => ({
    type: "workspace.tasks.list.response",
    payload: { requestId, workspaceId, tasks, error },
  });
  try {
    if (!(await workspaceRegistry.get(workspaceId))) {
      return reply([], "Workspace not found");
    }
    const tasks = await taskLedger.list(workspaceId);
    return reply(summarizeWorkspaceTasks(tasks), null);
  } catch (error) {
    logger.warn(
      { workspaceId, errorName: error instanceof Error ? error.name : "unknown" },
      "Failed to read workspace task ledger",
    );
    return reply([], "Could not read the workspace task ledger");
  }
}

export async function setWorkspaceTaskStatus(
  request: SetStatusRequest,
  {
    workspaceRegistry,
    taskLedger,
    logger,
    assertCurrent,
  }: {
    workspaceRegistry: Pick<WorkspaceRegistry, "get">;
    taskLedger: Pick<WorkspaceTaskLedgerStore, "setBlockingTaskStatus">;
    logger: Pick<Logger, "warn">;
    assertCurrent: () => void;
  },
): Promise<SetStatusResponse> {
  const { requestId, workspaceId, taskId } = request;
  const reply = (
    task: WorkspaceTaskSummary | null,
    error: string | null,
    errorCode?: SetStatusResponse["payload"]["errorCode"],
  ): SetStatusResponse => ({
    type: "workspace.tasks.set_status.response",
    payload: { requestId, workspaceId, taskId, task, error, ...(errorCode ? { errorCode } : {}) },
  });
  try {
    assertCurrent();
    const workspace = await workspaceRegistry.get(workspaceId);
    assertCurrent();
    if (workspace?.workspaceId !== workspaceId || workspace.archivedAt || workspace.background)
      return reply(null, "Workspace not found.", "not_found");
    const result = await taskLedger.setBlockingTaskStatus(workspaceId, request, assertCurrent);
    if (result.status === "not_found") return reply(null, "Task not found.", "not_found");
    const task = taskSummary(result.task);
    if (result.status === "stale_task")
      return reply(task, "This task changed. Refresh it before trying again.", "stale_task");
    if (result.status === "ineligible")
      return reply(task, "This task no longer requires a disposition.", "ineligible");
    return reply(task, null);
  } catch (error) {
    if (error instanceof TopicDecisionError) return reply(null, error.message, "access_denied");
    logger.warn({ workspaceId, err: error }, "Failed to set workspace task status");
    return reply(null, "Could not update the workspace task.", "write_failed");
  }
}

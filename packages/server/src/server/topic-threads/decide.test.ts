import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  WorkspaceTopicDecideRequestSchema,
  WorkspaceTopicDecideResponseSchema,
  type WorkspaceTopicReplyRequest,
} from "@getpaseo/protocol/messages";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { WorkspaceTaskLedgerStore } from "../agent/task-ledger/index.js";
import { retiredTopicDecision } from "./decide.js";
import { createTopicReplyRouter } from "./reply-router.js";
import { TopicThreadStore } from "./store.js";

const scope = { workspaceId: "workspace", mainAgentId: "main", topicKey: "task:ship" };
const decision = {
  ...scope,
  taskId: "ship",
  rootMessageId: "first",
  clientMessageId: "decision-message",
  resolutionKind: "durable_item",
  durableItemRequestId: "durable",
  expectedRevision: 0,
  decision: "approve",
  dispatchFollowup: true,
} as const;
const retired = "Workspace topic decisions have been retired.";

test.each([
  decision,
  {
    ...scope,
    clientMessageId: "question-message",
    resolutionKind: "task_blocking_question",
    expectedBlockingQuestionGeneration: "7dd7c7c9-becc-4148-b576-381da44c235b",
    note: "Proceed",
  },
])("keeps the retired reply shape for $resolutionKind", (input) => {
  const request = WorkspaceTopicDecideRequestSchema.parse({
    ...input,
    type: "workspace.topic.decide.request",
    requestId: "legacy-request",
  });
  const payload = retiredTopicDecision(request);
  const response = { type: "workspace.topic.decide.response", payload };
  expect(WorkspaceTopicDecideResponseSchema.parse(response)).toEqual(response);
  expect(payload).toEqual({
    requestId: "legacy-request",
    workspaceId: scope.workspaceId,
    topicKey: scope.topicKey,
    accepted: false,
    durableItem: null,
    task: null,
    routedTo: "none",
    targetAgentId: null,
    entry: null,
    error: retired,
  });
});

test("keeps historical decisions readable without offering a retry or submitting them as replies", async (context) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-retired-topic-decision-"));
  const store = new TopicThreadStore(home);
  const dispatch = vi.fn(async () => undefined);
  const router = createTopicReplyRouter({
    serverId: "host",
    store,
    taskLedger: new WorkspaceTaskLedgerStore(home),
    readAgent: async () => ({
      workspaceId: scope.workspaceId,
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    }),
    dispatch,
    broadcast: vi.fn(),
    logger: createTestLogger(),
  });
  context.onTestFinished(async () => {
    await router.close();
    await rm(home, { recursive: true, force: true });
  });
  const timestamp = "2026-11-01T00:00:00.000Z";
  const entryId = "0908fc01-ad67-43a0-8ae5-d88edc747749";
  const entry = {
    ...scope,
    entryId,
    taskId: "ship",
    rootMessageId: "first",
    sourceMessageId: "old-followup",
    role: "user_followup",
    origin: "butler_dispatch",
    text: "Old decision follow-up",
    routedAgentId: "main",
    status: "error",
    seq: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    retryable: true,
    delivery: { decisionPrompt: "Historical generated prompt" },
  };
  const directory = join(home, "topic-threads");
  const path = join(directory, "workspace.json");
  const original = JSON.stringify({
    version: 2,
    anchors: [],
    entries: [entry],
    decisions: [
      {
        input: decision,
        origin: "decision_reply",
        operationId: "dbc1a6f2-5a62-4499-9fc2-4838cdaa6689",
        taskCreatedAt: timestamp,
        status: "awaiting_decision",
        desiredStatus: "in_progress",
        taskId: "ship",
        rootMessageId: "first",
      },
    ],
  });
  await mkdir(directory);
  await writeFile(path, original);

  const history = await router.list({
    ...scope,
    type: "workspace.topic.list_entries.request",
    requestId: "list",
  });
  expect(history.payload).toMatchObject({
    error: null,
    entries: [{ entryId, origin: "butler_dispatch", text: entry.text, status: "error" }],
  });
  expect(history.payload.entries[0]).not.toHaveProperty("retryable");
  const reply: WorkspaceTopicReplyRequest = {
    ...scope,
    type: "workspace.topic.reply.request",
    requestId: "retry",
    clientMessageId: entry.sourceMessageId,
    text: entry.text,
  };
  for (const request of [
    reply,
    { ...reply, clientMessageId: decision.clientMessageId },
    { ...reply, clientMessageId: "new-attempt", retryOfEntryId: entryId },
    { ...reply, clientMessageId: `retry:${entryId}` },
  ]) {
    expect((await router.reply(request, true)).payload).toMatchObject({
      error: retired,
      entry: null,
      targetAgentId: null,
    });
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(await readFile(path, "utf8")).toBe(original);
});

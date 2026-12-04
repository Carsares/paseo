import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import type { z } from "zod";
import { describe, expect, it } from "vitest";
import { AgentMessageSchema } from "../../src/agent-message.js";
import {
  AgentConfirmFinishReportResponseSchema,
  AgentExplicitFinishReportSchema,
  MutableDaemonConfigSchema,
  parseServerInfoStatusPayload,
  PluginRpcInvokeResponseSchema,
  TopicThreadEntrySchema,
  WSInboundMessageSchema,
  WSOutboundMessageSchema,
} from "../../src/messages.js";
import { validateWSOutboundMessage } from "../../src/validation/ws-outbound.js";

interface GeneratedSchema {
  safeParse(input: unknown): { success: boolean; data?: unknown };
}

const protocolRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const generatedWSOutboundPath = resolve(
  protocolRoot,
  "src/generated/validation/ws-outbound.aot.ts",
);
const require = createRequire(import.meta.url);

async function compileInlineSchema(sourceSchema: string): Promise<GeneratedSchema> {
  const scratchRoot = resolve(protocolRoot, "../../.tmp");
  await mkdir(scratchRoot, { recursive: true });
  const tempDir = await mkdtemp(join(scratchRoot, "paseo-zod-aot-"));

  try {
    const sourcePath = join(tempDir, "schema.source.js");
    const outputPath = join(tempDir, "schema.generated.ts");
    await writeFile(join(tempDir, "package.json"), '{"type":"module"}\n');
    await writeFile(
      sourcePath,
      [
        'import { z } from "zod";',
        'import { compile } from "zod-aot";',
        sourceSchema,
        "export const Schema = compile(SourceSchema);",
        "",
      ].join("\n"),
    );

    const zodAotEntry = require.resolve("zod-aot");
    const zodAotRoot = resolve(dirname(zodAotEntry), "..");
    const [{ discoverSchemas }, { compileSchemas }, { generateCompiledFileContent }] =
      await Promise.all([
        import(pathToFileURL(resolve(zodAotRoot, "dist/discovery.js")).href),
        import(pathToFileURL(resolve(zodAotRoot, "dist/core/pipeline.js")).href),
        import(pathToFileURL(resolve(zodAotRoot, "dist/cli/emitter.js")).href),
      ]);

    const schemas = await discoverSchemas(sourcePath, { cacheBust: true });
    const compiled = compileSchemas(schemas, { mode: "inline" });
    const content = generateCompiledFileContent(compiled, "./schema.source.js", {
      zodCompat: false,
    });
    await writeFile(outputPath, content);

    const jiti = createJiti(import.meta.url, { moduleCache: false });
    const generated = await jiti.import(outputPath);
    return generated.Schema as GeneratedSchema;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

describe("WS outbound zod-aot validation", () => {
  it("validates timeline locate replies and accepts older hosts without the capability", () => {
    const legacy = {
      status: "server_info",
      serverId: "host",
      features: { wholeTurnTimeline: true },
    };
    expect(parseServerInfoStatusPayload(legacy)?.features?.agentTimelineLocate).toBeUndefined();
    expect(
      parseServerInfoStatusPayload({
        ...legacy,
        features: { ...legacy.features, agentTimelineLocate: true },
      })?.features?.agentTimelineLocate,
    ).toBe(true);

    const request = {
      type: "session",
      message: {
        type: "agent.timeline.locate.request",
        requestId: "r",
        agentId: "a",
        reportId: "report:exact",
      },
    };
    expect(WSInboundMessageSchema.safeParse(request).success).toBe(true);
    expect(
      WSInboundMessageSchema.safeParse({
        ...request,
        message: { ...request.message, reportId: 1 },
      }).success,
    ).toBe(false);

    const result = { requestId: "r", agentId: "a", epoch: "e", error: null };
    const frame = (payload: unknown) => ({
      type: "session",
      message: { type: "agent.timeline.locate.response", payload },
    });
    for (const payload of [
      result,
      { ...result, anchor: { kind: "assistant_reply", messageId: "m", seq: 4 } },
      { ...result, anchor: { kind: "user_question", seq: 1 } },
    ]) {
      expect(validateWSOutboundMessage(frame(payload))).toEqual({
        success: true,
        data: frame(payload),
      });
    }
    expect(
      validateWSOutboundMessage(
        frame({
          ...result,
          anchor: { kind: "assistant_reply", seq: 0 },
        }),
      ).success,
    ).toBe(false);
  });

  it("keeps auxiliary model fields optional for existing config and report messages", () => {
    const config = { mcp: { injectIntoAgents: false } };
    const legacyConfig = MutableDaemonConfigSchema.omit({ mainControlAuxiliaryModel: true });
    expect(MutableDaemonConfigSchema.parse(config)).toEqual(legacyConfig.parse(config));
    expect(
      legacyConfig.parse({
        ...config,
        mainControlAuxiliaryModel: { provider: "openai", model: "model", fastRouteEnabled: true },
      }),
    ).toMatchObject(config);

    const report = {
      event: "message",
      sender: { id: "child" },
      text: "Tests did not run.",
      reportStatus: "completed",
    } as const;
    const legacyReport = AgentMessageSchema.omit({ reportSummary: true });
    expect(AgentMessageSchema.parse(report)).toEqual(report);
    const points = [{ text: report.text, evidence: report.text }];
    expect(legacyReport.parse({ ...report, reportSummary: points })).toEqual(report);
    expect(
      AgentMessageSchema.safeParse({
        ...report,
        reportSummary: [...points, ...points, ...points, ...points],
      }).success,
    ).toBe(false);
  });

  it("accepts correlated Main Control recommendations and rejects an oversized result", () => {
    const frame = {
      type: "session",
      message: {
        type: "workspace.main_control.recommend_route.response",
        payload: {
          requestId: "request",
          draftVersion: "opaque-draft",
          recommendations: [
            { target: { kind: "topic", id: "task:build" }, title: "Build", reason: "Same task" },
          ],
        },
      },
    };
    expect(validateWSOutboundMessage(frame)).toMatchObject({ success: true, data: frame });
    const { recommendations } = frame.message.payload;
    const oversized = {
      ...frame,
      message: {
        ...frame.message,
        payload: {
          ...frame.message.payload,
          recommendations: [...recommendations, ...recommendations, ...recommendations],
        },
      },
    };
    expect(validateWSOutboundMessage(oversized).success).toBe(false);
  });
  describe("workspace topic, read state and todo messages", () => {
    const timestamp = "2026-11-26T00:00:00.000Z";
    const workspaceId = "ws-1";
    const mainAgentId = "main-1";
    const topicKey = "topic-1";
    const entry = {
      workspaceId,
      mainAgentId,
      topicKey,
      entryId: "entry-1",
      role: "agent_reply",
      routedAgentId: "lead-1",
      text: "Review complete.",
      status: "completed",
      seq: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const snapshot = {
      workspaceId,
      mainAgentId,
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [
        {
          topicKey,
          readUpToSeq: -1,
          readUpToTimestampMs: 0,
          markedUnreadAtMs: null,
          updatedAt: timestamp,
        },
      ],
      revision: 0,
    };
    const item = {
      workspaceId,
      todoId: "todo-1",
      title: "Review",
      status: "pending",
      checklist: [{ itemId: "check-1", text: "Read the report", completed: false }],
      dueAt: timestamp,
      remindBeforeMinutes: null,
      snoozedUntil: null,
      lastDueNotifiedAt: null,
      source: { mainAgentId, topicKey, topicTitlePreview: "Review" },
      assignedAgentId: null,
      revision: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
    };
    const correlation = { requestId: "req-1", error: null };

    it.each([
      [
        "workspace.topic.reply.response",
        {
          ...correlation,
          workspaceId,
          topicKey,
          routedTo: "lead",
          targetAgentId: "lead-1",
          entry,
        },
      ],
      ["workspace.topic.list_entries.response", { ...correlation, workspaceId, entries: [entry] }],
      ["workspace.topic_read.get_state.response", { ...correlation, snapshot }],
      ["workspace.topic_read.mark.response", { ...correlation, snapshot }],
      ["workspace.topic_read.mark_all.response", { ...correlation, snapshots: [snapshot] }],
      ["workspace.todo.list.response", { ...correlation, items: [item] }],
      ["workspace.todo.upsert.response", { ...correlation, item }],
      ["workspace.todo.set_status.response", { ...correlation, item }],
      ["workspace.todo.delete.response", { ...correlation, todoId: item.todoId, deleted: true }],
      ["workspace.topic.thread.updated", { workspaceId, mainAgentId, entry }],
      ["workspace.topic_read.updated", { snapshot }],
      ["workspace.todo.updated", { workspaceId, item: null, deletedTodoId: item.todoId }],
      ["workspace.todo.due_triggered", { workspaceId, kind: "due", item, shouldNotify: true }],
    ] as const)("validates %s in both outbound parsers", (type, payload) => {
      const envelope = { type: "session", message: { type, payload } };
      expect(WSOutboundMessageSchema.parse(envelope)).toEqual(envelope);
      expect(validateWSOutboundMessage(envelope)).toEqual({ success: true, data: envelope });
    });

    it.each([undefined, "technical", "clarification", "redline", "invalid"])(
      "validates blocker category %s in topic updates and reads",
      (blockerCategory) => {
        const legacyReport = {
          ...entry,
          text: "Need a decision.",
          origin: "subagent_report",
          reportStatus: "blocked",
        };
        const report =
          blockerCategory === undefined ? legacyReport : { ...legacyReport, blockerCategory };
        const messages = [
          {
            type: "workspace.topic.thread.updated",
            payload: { workspaceId, mainAgentId, entry: report },
          },
          {
            type: "workspace.topic.list_entries.response",
            payload: { ...correlation, workspaceId, entries: [report] },
          },
        ];

        for (const message of messages) {
          const envelope = { type: "session", message };
          if (blockerCategory === "invalid") {
            expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(false);
            expect(validateWSOutboundMessage(envelope).success).toBe(false);
          } else {
            expect(WSOutboundMessageSchema.parse(envelope)).toEqual(envelope);
            expect(validateWSOutboundMessage(envelope)).toEqual({ success: true, data: envelope });
          }
        }

        expect(TopicThreadEntrySchema.omit({ blockerCategory: true }).parse(report)).toEqual(
          legacyReport,
        );
      },
    );

    it("rejects an invalid nested deadline in both outbound parsers", () => {
      const envelope = {
        type: "session",
        message: {
          type: "workspace.todo.due_triggered",
          payload: {
            workspaceId,
            item: { ...item, dueAt: "tomorrow" },
            kind: "due",
            shouldNotify: true,
          },
        },
      };
      expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(false);
      expect(validateWSOutboundMessage(envelope).success).toBe(false);
    });
  });

  describe("workspace butler messages", () => {
    const timestamp = "2026-11-26T00:00:00.000Z";
    const workspaceId = "ws-1";
    const mainAgentId = "main-1";
    const topicKey = "topic-1";
    const binding = { workspaceId, topicKey, taskId: "task-1", rootMessageId: "prompt-1" };
    const anchor = {
      ...binding,
      mainAgentId,
      rootPromptText: "Inspect startup",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const task = {
      taskId: binding.taskId,
      title: "Inspect startup",
      status: "in_progress",
      tier: "T1",
      participants: [],
      touchedFiles: ["src/startup.ts"],
      fileConflicts: [
        {
          path: "src/startup.ts",
          peers: [{ taskId: "task-2", title: "Fix startup", status: "in_progress" }],
        },
      ],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const durableItem = {
      ...binding,
      requestId: "item-1",
      sourceAgentId: "lead-1",
      sourceTurnId: "turn-1",
      kind: "acceptance",
      title: "Review startup",
      evidence: [],
      revision: 1,
      createdAt: timestamp,
      status: "decided",
      decision: "approve",
      decidedAt: timestamp,
    };
    const entry = {
      ...binding,
      mainAgentId,
      entryId: "entry-1",
      role: "system_note",
      routedAgentId: mainAgentId,
      text: "Accepted.",
      status: "completed",
      seq: 1,
      origin: "decision_reply",
      durableItemRequestId: durableItem.requestId,
      decision: "approve",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const decisionPayload = {
      requestId: "req-1",
      workspaceId,
      topicKey,
      durableItem,
      task,
      routedTo: "none",
      targetAgentId: null,
      entry,
      accepted: true,
      error: null,
    };

    it.each([
      ["workspace.topic.decide.response", decisionPayload],
      [
        "workspace.topic.decide.response",
        {
          ...decisionPayload,
          durableItem: null,
          task: null,
          entry: null,
          accepted: false,
          error: "Revision changed.",
          errorCode: "revision_conflict",
        },
      ],
      [
        "workspace.topic.decide.response",
        {
          ...decisionPayload,
          durableItem: null,
          task: {
            ...task,
            status: "awaiting_decision",
            blockingQuestion: "Which owner?",
            blockingQuestionGeneration: "31952c69-ce68-49f4-87a6-b36647a83eca",
          },
          entry: null,
          accepted: false,
          error: "The blocking question changed.",
          errorCode: "stale_blocking_question",
        },
      ],
      ["workspace.topic.anchor.updated", { workspaceId, mainAgentId, anchor }],
      ["workspace.tasks.updated", { workspaceId, tasks: [task] }],
      ["workspace.durable_item.updated", { workspaceId, item: durableItem }],
      ["workspace.topic.thread.updated", { workspaceId, mainAgentId, entry, anchor }],
      [
        "workspace.topic.list_entries.response",
        { workspaceId, requestId: "req-1", entries: [entry], anchors: [anchor], error: null },
      ],
    ] as const)("validates %s in both outbound parsers", (type, payload) => {
      const envelope = { type: "session", message: { type, payload } };
      expect(WSOutboundMessageSchema.parse(envelope)).toEqual(envelope);
      expect(validateWSOutboundMessage(envelope)).toEqual({ success: true, data: envelope });
    });

    it.each([
      ["workspace.topic.thread.updated", { workspaceId, mainAgentId, anchor }],
      [
        "workspace.topic.anchor.updated",
        { workspaceId, mainAgentId, anchor: { ...anchor, createdAt: "yesterday" } },
      ],
      [
        "workspace.durable_item.updated",
        { workspaceId, item: { ...durableItem, decision: "skip" } },
      ],
      ["workspace.topic.decide.response", { ...decisionPayload, routedTo: "remote" }],
      [
        "workspace.tasks.updated",
        { workspaceId, tasks: [{ ...task, blockingQuestionGeneration: "not-a-uuid" }] },
      ],
    ] as const)("rejects malformed %s in both outbound parsers", (type, payload) => {
      const envelope = { type: "session", message: { type, payload } };
      expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(false);
      expect(validateWSOutboundMessage(envelope).success).toBe(false);
    });
  });

  it("validates correlated workbench replies and their nested discriminated branches", () => {
    const decision = {
      type: "session",
      message: {
        type: "workspace.durable_item.decide.response",
        payload: {
          requestId: "call-1",
          durableItemRequestId: "item-1",
          workspaceId: "workspace-1",
          error: null,
          item: {
            workspaceId: "workspace-1",
            requestId: "item-1",
            sourceAgentId: "main-1",
            sourceTurnId: "turn-1",
            kind: "acceptance",
            title: "Review startup changes",
            status: "decided",
            decision: "approve",
            revision: 2,
            createdAt: "2026-11-24T00:00:00Z",
            decidedAt: "2026-11-24T01:00:00Z",
            evidence: [
              { type: "file", path: "startup-trace.md", fingerprint: "trace-1" },
              {
                type: "git",
                path: "boot.ts",
                repoRoot: "/repo",
                headSha: "abc",
                blobOrIndexFingerprint: "blob-1",
              },
            ],
          },
        },
      },
    };
    const graph = {
      type: "session",
      message: {
        type: "checkout.git.log.query.response",
        payload: {
          requestId: "graph-1",
          cwd: "/repo",
          error: null,
          commits: [],
          hasMore: false,
          nextCursor: null,
          approxBytes: 100,
        },
      },
    };
    for (const envelope of [decision, graph]) {
      expect(WSOutboundMessageSchema.parse(envelope)).toEqual(envelope);
      expect(validateWSOutboundMessage(envelope)).toMatchObject({ success: true, data: envelope });
    }
    const { item, ...payload } = decision.message.payload;
    const { decision: _choice, ...invalidItem } = item;
    const invalidDecision = {
      ...decision,
      message: { ...decision.message, payload: { ...payload, item: invalidItem } },
    };
    expect(validateWSOutboundMessage(invalidDecision).success).toBe(false);
  });

  it("preserves the Git identifiers in responses and accepts staging-only working trees", () => {
    const result = { cwd: "/repo", repoRoot: "/repo", requestId: "req-1", error: null };
    const rebaseId = "rebase:v1/b+=";
    const workingTree = {
      repoRoot: "/repo",
      headSha: "a".repeat(40),
      currentBranch: "main",
      operationState: "idle",
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
      activeAgents: [],
    };
    const conflict = {
      path: "boot.ts",
      status: "UU",
      base: null,
      ours: null,
      theirs: null,
      hunks: [],
    };
    const inspect = (entry: typeof conflict & { conflictFingerprint?: string }) => ({
      type: "checkout.git.conflict.inspect.response",
      payload: { ...result, conflicts: [entry] },
    });
    for (const message of [
      inspect({ ...conflict, conflictFingerprint: "snapshot:v1/a+=" }),
      {
        type: "checkout.git.rebase.execute.response",
        payload: { ...result, success: true, rebaseId },
      },
      {
        type: "checkout.git.rebase.act.response",
        payload: { ...result, success: true, rebaseId },
      },
      ...[workingTree, { ...workingTree, operationState: "rebase_paused", rebaseId }].map(
        (tree) => ({
          type: "checkout.git.working_tree.get.response",
          payload: { ...result, workingTree: tree },
        }),
      ),
      {
        type: "checkout_commit_response",
        payload: { cwd: "/repo", requestId: "legacy-1", success: true, error: null },
      },
    ]) {
      const envelope = { type: "session", message };
      expect(validateWSOutboundMessage(envelope)).toMatchObject({ success: true, data: envelope });
    }
    for (const message of [
      inspect(conflict),
      inspect({ ...conflict, conflictFingerprint: "" }),
      {
        type: "checkout.git.rebase.execute.response",
        payload: { ...result, success: true },
      },
      {
        type: "checkout.git.rebase.act.response",
        payload: { ...result, success: true, rebaseId: "" },
      },
    ]) {
      expect(validateWSOutboundMessage({ type: "session", message }).success).toBe(false);
    }
  });

  it("applies defaults inside discriminated-union branches", async () => {
    const schema = await compileInlineSchema(`
const SourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("with_default"),
    enabled: z.boolean().default(true),
  }),
  z.object({
    type: z.literal("without_default"),
    label: z.string(),
  }),
]);
`);

    expect(schema.safeParse({ type: "with_default" })).toMatchObject({
      success: true,
      data: { type: "with_default", enabled: true },
    });
  });

  it("routes tool-call-like status unions through the current sequential item union", async () => {
    const schema = await compileInlineSchema(`
const ToolCallItemSchema = z.discriminatedUnion("status", [
  z.object({ type: z.literal("tool_call"), status: z.literal("running"), callId: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("completed"), callId: z.string(), output: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("failed"), callId: z.string(), error: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("canceled"), callId: z.string() }),
]);

const TimelineItemSchema = z.union([
  z.object({ type: z.literal("assistant_message"), text: z.string() }),
  ToolCallItemSchema,
]);

const SourceSchema = z.object({
  item: TimelineItemSchema,
});
`);

    expect(
      schema.safeParse({ item: { type: "tool_call", status: "running", callId: "run" } }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "running", callId: "run" } },
    });
    expect(
      schema.safeParse({
        item: { type: "tool_call", status: "completed", callId: "done", output: "ok" },
      }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "completed", callId: "done", output: "ok" } },
    });
    expect(
      schema.safeParse({
        item: { type: "tool_call", status: "failed", callId: "fail", error: "boom" },
      }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "failed", callId: "fail", error: "boom" } },
    });
    expect(
      schema.safeParse({ item: { type: "tool_call", status: "canceled", callId: "stop" } }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "canceled", callId: "stop" } },
    });
  });

  it("accepts a minimal valid envelope and rejects a corrupted envelope", () => {
    expect(validateWSOutboundMessage({ type: "pong" }).success).toBe(true);
    expect(validateWSOutboundMessage({ type: "not_a_message" }).success).toBe(false);
  });

  it("validates both directions of the inbox flush RPC", () => {
    const request = {
      type: "session",
      message: { type: "agent.inbox.flush.request", agentId: "parent", requestId: "flush-1" },
    };
    expect(WSInboundMessageSchema.parse(request)).toEqual(request);
    expect(
      WSInboundMessageSchema.safeParse({
        ...request,
        message: { ...request.message, agentId: null },
      }).success,
    ).toBe(false);

    const response = {
      type: "session",
      message: {
        type: "agent.inbox.flush.response",
        payload: { agentId: "parent", requestId: "flush-1", success: true, error: null },
      },
    };
    expect(validateWSOutboundMessage(response)).toEqual({ success: true, data: response });
    expect(
      validateWSOutboundMessage({
        ...response,
        message: {
          ...response.message,
          payload: { ...response.message.payload, error: undefined },
        },
      }).success,
    ).toBe(false);
  });

  it.each([
    { reportStatus: undefined },
    { reportStatus: "completed" },
    { reportStatus: "blocked" },
    { reportStatus: "invalid" },
    { reportStatus: "blocked", blockerCategory: "technical" },
    { reportStatus: "blocked", blockerCategory: "clarification" },
    { reportStatus: "blocked", blockerCategory: "redline" },
    { reportStatus: "blocked", blockerCategory: "invalid" },
  ])(
    "validates timeline reports with status $reportStatus and category $blockerCategory",
    ({ reportStatus, blockerCategory }) => {
      const report = {
        event: "finished",
        sender: { id: "child" },
        text: "Report",
        ...(reportStatus === undefined ? {} : { reportStatus }),
      };
      const agentMessage = blockerCategory === undefined ? report : { ...report, blockerCategory };
      const envelope = {
        type: "session",
        message: {
          type: "agent_stream",
          payload: {
            agentId: "parent",
            timestamp: "2026-11-23T00:00:00.000Z",
            event: {
              type: "timeline",
              provider: "claude",
              item: {
                type: "tool_call",
                name: "send_agent_message",
                callId: "report-1",
                status: "completed",
                error: null,
                detail: { type: "plain_text", text: "Report" },
                agentMessage,
              },
            },
          },
        },
      };
      const result = validateWSOutboundMessage(envelope);
      if (reportStatus === "invalid" || blockerCategory === "invalid") {
        expect(result.success).toBe(false);
      } else {
        expect(result).toEqual({ success: true, data: envelope });
        expect(AgentMessageSchema.omit({ blockerCategory: true }).parse(agentMessage)).toEqual(
          report,
        );
      }
    },
  );

  it.each([undefined, "technical", "clarification", "redline", "invalid"])(
    "validates cross-host report push, pull and confirmation with category %s",
    (blockerCategory) => {
      const baseReport = {
        id: "report-1",
        prompt: "Need a decision",
        title: "Child",
        event: "finished",
        parentReportStatus: "blocked",
      };
      const baseConfirmation = { fingerprint: "report-fingerprint" };
      const category = blockerCategory === undefined ? {} : { blockerCategory };
      const report = { ...baseReport, ...category };
      const confirmedReport = { ...baseConfirmation, ...category };
      const correlation = {
        requestId: "request-1",
        childAgentId: "child",
        parentAgentId: "parent",
      };
      const push = {
        type: "session",
        message: { type: "agent.finish_reports.push.request", ...correlation, report },
      };
      const confirm = {
        type: "session",
        message: {
          type: "agent.finish_reports.confirm.response",
          payload: {
            ...correlation,
            reportId: baseReport.id,
            accepted: true,
            error: null,
            confirmedReport,
          },
        },
      };
      const pull = {
        type: "session",
        message: {
          type: "agent.finish_reports.pull.response",
          payload: { requestId: "request-1", ownsChild: true, reports: [report], error: null },
        },
      };

      const pushResult = WSInboundMessageSchema.safeParse(push);
      const confirmResult = WSInboundMessageSchema.safeParse(confirm);
      const pullResult = validateWSOutboundMessage(pull);
      if (blockerCategory === "invalid") {
        expect(pushResult.success).toBe(false);
        expect(confirmResult.success).toBe(false);
        expect(pullResult.success).toBe(false);
      } else {
        expect(pushResult).toEqual({ success: true, data: push });
        expect(confirmResult).toEqual({ success: true, data: confirm });
        expect(pullResult).toEqual({ success: true, data: pull });
        expect(
          AgentExplicitFinishReportSchema.omit({ blockerCategory: true }).parse(report),
        ).toEqual(baseReport);
        expect(
          AgentConfirmFinishReportResponseSchema.shape.payload.shape.confirmedReport
            .unwrap()
            .omit({ blockerCategory: true })
            .parse(confirmedReport),
        ).toEqual(baseConfirmation);
      }
    },
  );

  it("accepts hosts with or without the Main Control system prompt capability", () => {
    const payload = { status: "server_info", serverId: "host", features: { agentProfiles: true } };
    expect(parseServerInfoStatusPayload(payload)?.features).toEqual({ agentProfiles: true });
    for (const supported of [true, false]) {
      const features = { ...payload.features, mainControlAppendSystemPrompt: supported };
      expect(parseServerInfoStatusPayload({ ...payload, features })?.features).toEqual(features);
    }
    expect(
      parseServerInfoStatusPayload({
        ...payload,
        features: { mainControlAppendSystemPrompt: "true" },
      }),
    ).toBeNull();
  });

  it("preserves an empty Main Control system prompt and rejects non-string config values", () => {
    const envelope = (config: unknown) => ({
      type: "session",
      message: { type: "get_daemon_config_response", payload: { requestId: "config", config } },
    });
    const config = { mcp: { injectIntoAgents: true } };
    expect(validateWSOutboundMessage(envelope(config)).success).toBe(true);
    expect(
      validateWSOutboundMessage(envelope({ ...config, mainControlAppendSystemPrompt: "" })),
    ).toMatchObject({
      success: true,
      data: { message: { payload: { config: { mainControlAppendSystemPrompt: "" } } } },
    });
    expect(
      validateWSOutboundMessage(envelope({ ...config, mainControlAppendSystemPrompt: true }))
        .success,
    ).toBe(false);
  });

  it("accepts explicit empty prompt patches and patches from existing clients", () => {
    const asRequest = (config: unknown) => ({
      type: "session",
      message: { type: "set_daemon_config_request", requestId: "patch", config },
    });
    for (const config of [
      { appendSystemPrompt: "Existing client" },
      { mainControlAppendSystemPrompt: "" },
    ]) {
      const request = asRequest(config);
      expect(WSInboundMessageSchema.parse(request)).toEqual(request);
    }
    expect(
      WSInboundMessageSchema.safeParse(asRequest({ mainControlAppendSystemPrompt: false })).success,
    ).toBe(false);
  });

  it("validates a workspace summary with a text attachment", () => {
    const envelope = {
      type: "session",
      message: {
        type: "workspace.agents.summary.response",
        payload: {
          workspaceId: "wks_1234567890abcdef",
          requestId: "summary",
          summaryText: "Work finished",
          attachment: { type: "text", mimeType: "text/plain", text: "Work finished" },
          entries: [],
          error: null,
        },
      },
    };
    expect(validateWSOutboundMessage(envelope)).toEqual({ success: true, data: envelope });
    expect(
      validateWSOutboundMessage({
        ...envelope,
        message: {
          ...envelope.message,
          payload: {
            ...envelope.message.payload,
            attachment: { ...envelope.message.payload.attachment, text: 123 },
          },
        },
      }).success,
    ).toBe(false);
  });

  it("accepts project config responses with and without setup commit status", () => {
    const payload = {
      requestId: "project-config-read",
      repoRoot: "/repo",
      ok: true,
      config: null,
      revision: null,
    };
    const envelope = (
      responsePayload: typeof payload & {
        hasUncommittedWorktreeSetupChanges?: boolean;
      },
    ) => ({
      type: "session",
      message: {
        type: "read_project_config_response",
        payload: responsePayload,
      },
    });

    expect(validateWSOutboundMessage(envelope(payload)).success).toBe(true);
    expect(
      validateWSOutboundMessage(envelope({ ...payload, hasUncommittedWorktreeSetupChanges: true }))
        .success,
    ).toBe(true);
  });

  it("accepts a compact provider snapshot envelope", () => {
    const envelope = {
      type: "session",
      message: {
        type: "get_providers_snapshot_response",
        payload: {
          entries: [],
          compactSnapshot: {
            entries: [
              {
                provider: "pi",
                status: "ready",
                enabled: true,
                models: [{ id: "model-a", label: "Model A", thinkingSet: 0 }],
              },
            ],
            thinkingSets: [
              {
                options: [{ id: "high", label: "High", isDefault: true }],
                defaultOptionId: "high",
              },
            ],
          },
          snapshotHash: "snapshot-hash",
          generatedAt: "2026-08-04T00:00:00.000Z",
          requestId: "provider-snapshot",
        },
      },
    };

    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
    });
  });

  it.each([
    {
      name: "dedicated attention message",
      message: {
        type: "agent_attention_required",
        payload: {
          agentId: "agent-1",
          reason: "finished",
          timestamp: "2026-07-22T18:00:00.000Z",
          shouldNotify: true,
          notification: {
            title: "Agent finished",
            body: "Done",
            data: {
              serverId: "server-1",
              workspaceId: "workspace-1",
              agentId: "agent-1",
              topicKey: "task:one",
              reason: "finished",
            },
          },
        },
      },
    },
    {
      name: "agent stream attention event",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          timestamp: "2026-07-22T18:00:00.000Z",
          event: {
            type: "attention_required",
            provider: "codex",
            reason: "finished",
            timestamp: "2026-07-22T18:00:00.000Z",
            shouldNotify: true,
            notification: {
              title: "Agent finished",
              body: "Done",
              data: {
                serverId: "server-1",
                workspaceId: "workspace-1",
                agentId: "agent-1",
                topicKey: "task:two",
                reason: "finished",
              },
            },
          },
        },
      },
    },
  ])("preserves the workspace and topic address in a $name", ({ message }) => {
    const envelope = { type: "session", message };

    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
    });
  });

  it("preserves turn metrics on a completed turn and on its timeline row", () => {
    const metrics = [
      { label: "Model", value: "gpt-5.5" },
      { label: "Cache", value: "82%", tone: "ok" },
    ];
    const completed = {
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          event: { type: "turn_completed", provider: "codex", turnId: "turn-1", metrics },
          timestamp: "2026-11-22T00:00:00.000Z",
        },
      },
    };
    const timeline = {
      type: "session",
      message: {
        type: "fetch_agent_timeline_response",
        payload: {
          requestId: "timeline",
          agentId: "agent-1",
          agent: null,
          direction: "tail",
          projection: "projected",
          epoch: "epoch-1",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
          startCursor: null,
          endCursor: null,
          hasOlder: false,
          hasNewer: false,
          entries: [
            {
              provider: "codex",
              item: { type: "assistant_message", text: "Done" },
              timestamp: "2026-11-22T00:00:00.000Z",
              seqStart: 1,
              seqEnd: 1,
              sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
              collapsed: [],
              turnMetrics: metrics,
            },
          ],
          error: null,
        },
      },
    };

    expect(validateWSOutboundMessage(completed)).toEqual({ success: true, data: completed });
    expect(validateWSOutboundMessage(timeline)).toEqual({ success: true, data: timeline });
  });

  it("emits runtime imports with .js extensions", async () => {
    const generated = await readFile(generatedWSOutboundPath, "utf8");
    expect(generated).toContain('from "./ws-outbound-schema-metadata.js"');
  });

  it("accepts a forge.search.response envelope", () => {
    const result = validateWSOutboundMessage({
      type: "session",
      message: {
        type: "forge.search.response",
        payload: {
          items: [
            {
              kind: "change_request",
              number: 17,
              title: "Fix search",
              url: "https://gitlab.com/acme/repo/-/merge_requests/17",
              state: "open",
              body: null,
              labels: [],
            },
          ],
          authState: "authenticated",
          error: null,
          requestId: "search-forge",
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts a legacy github_search_response envelope", () => {
    const result = validateWSOutboundMessage({
      type: "session",
      message: {
        type: "github_search_response",
        payload: {
          items: [
            {
              kind: "pr",
              number: 42,
              title: "Legacy PR",
              url: "https://github.com/acme/repo/pull/42",
              state: "open",
              body: null,
              labels: [],
            },
          ],
          featuresEnabled: true,
          githubFeaturesEnabled: true,
          authState: "authenticated",
          error: null,
          requestId: "search-github",
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("keeps each generated validator function small", async () => {
    // A single function for the whole protocol made V8's Maglev tier spend ~800 MB and seconds compiling it.
    const generated = await readFile(generatedWSOutboundPath, "utf8");
    const starts = [...generated.matchAll(/function safeParse_\w+\(/g)].map((match) => match.index);
    const sizes = starts.map((start, index) => (starts[index + 1] ?? generated.length) - start);

    expect(Math.max(...sizes)).toBeLessThan(1_000_000);
    expect(sizes.length).toBeGreaterThan(1);
  });

  it("keeps nested union issue paths rooted at the envelope", () => {
    // Generated validators root branch issues at the input; runtime Zod reports them relative to the union.
    const envelope = {
      type: "session",
      message: {
        type: "read_project_config_response",
        payload: { repoRoot: "/repo", ok: true, config: {}, revision: { mtimeMs: 1, size: 1 } },
      },
    };
    const paths = (issues: z.core.$ZodIssue[]): PropertyKey[][] =>
      issues.flatMap((issue) => [
        issue.path,
        ...(issue.code === "invalid_union" ? paths(issue.errors.flat()) : []),
      ]);

    const result = validateWSOutboundMessage(envelope);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(paths(result.error.issues)).toEqual([
      ["message", "payload"],
      ["message", "payload", "requestId"],
      ["message", "payload", "requestId"],
      ["message", "payload", "ok"],
      ["message", "payload", "error"],
    ]);
  });

  it.each([
    { name: "a legacy agent", inbox: {} },
    {
      name: "an agent with a pending subagent inbox",
      inbox: {
        pendingSubagentInbox: {
          count: 2,
          items: [
            { agentId: "child-1", event: "message" },
            {
              agentId: "child-2",
              serverId: "host-2",
              title: "Remote child",
              event: "finished",
              reportStatus: "blocked",
            },
          ],
        },
      },
    },
  ])("validates $name in an agent broadcast and applies defaults", ({ inbox }) => {
    const envelope = {
      type: "session",
      message: {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: {
            id: "agent-1",
            provider: "claude",
            cwd: "/repo",
            model: "model",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            lastUserMessageAt: "2026-01-01T00:00:00.000Z",
            status: "initializing",
            capabilities: {
              supportsStreaming: false,
              supportsSessionPersistence: false,
              supportsDynamicModes: false,
              supportsMcpServers: false,
              supportsReasoningStream: false,
              supportsToolInvocations: false,
            },
            currentModeId: "default",
            availableModes: [],
            pendingPermissions: [],
            persistence: { provider: "claude", sessionId: "session-1" },
            title: "Agent",
            ...inbox,
          },
        },
      },
    };

    const result = validateWSOutboundMessage(envelope);
    const expected = WSOutboundMessageSchema.safeParse(envelope);

    expect(expected.success).toBe(true);
    expect(result).toEqual(expected);
    expect(result.success && result.data).toMatchObject({
      message: {
        payload: { agent: { capabilities: { supportsRewindConversation: false }, ...inbox } },
      },
    });
  });
});

it("accepts omitted RPC output so the receiving client can apply schema defaults", () => {
  const message = { type: "plugin.rpc.invoke.response", payload: { requestId: "default-output" } };
  expect(PluginRpcInvokeResponseSchema.safeParse(message).success).toBe(true);
});

describe("generated workspace topic control validators", () => {
  const scope = { workspaceId: "workspace", mainAgentId: "main" };
  const turnA = {
    targetServerId: "host",
    targetAgentId: "specialist",
    sessionGeneration: "generation",
    turnId: "a",
  };
  const turnB = { ...turnA, turnId: "b" };
  const evidence = { ...turnA, evidenceId: "deliverable-a", evidenceRevision: 4 };
  const now = "2026-11-27T00:00:00.000Z";
  const topic = {
    scope: { ...scope, topicKey: "task:a" },
    revision: 5,
    inputs: [],
    milestones: [],
    permissions: [],
    delegations: [
      {
        delegationId: "a",
        recipient: { targetServerId: "host", targetAgentId: "specialist" },
        state: "completed",
        turn: turnA,
        conclusion: {
          resultKind: "final_body",
          delegationId: "a",
          turn: turnA,
          evidenceRef: evidence,
          preview: "Desktop verified",
          verificationGaps: ["Mobile"],
        },
      },
    ],
    reportCoverage: {
      revision: 1,
      required: 2,
      received: 1,
      reports: [
        { delegationId: "a", state: "received", evidenceRef: evidence },
        {
          delegationId: "b",
          recipient: { targetServerId: "host", targetAgentId: "required-reporter" },
          state: "pending",
        },
      ],
    },
    acceptance: {
      state: "awaiting_acceptance",
      decisionItemId: "accept-a",
      decisionRevision: 1,
      delivery: evidence,
    },
  };
  const permission = {
    delegationId: "b",
    turn: turnB,
    sourceRequestId: "original-permission-b",
    revision: 1,
    requestedAt: now,
    state: "pending",
  };
  const list = (view: unknown, snapshotFields?: object, topicFields?: object) => ({
    type: "session",
    message: {
      type: "workspace.topic.control.list.response",
      payload: {
        requestId: "list",
        result: {
          status: "ok",
          snapshot: {
            ...scope,
            snapshotEpoch: "epoch",
            revision: 7,
            nextCursor: null,
            ...snapshotFields,
            topics: [
              { ...topic, ...topicFields },
              {
                ...topic,
                scope: { ...scope, topicKey: "task:b" },
                delegations: [],
                reportCoverage: { revision: 1, required: 1, received: 0, reports: [] },
                acceptance: { state: "not_requested" },
                permissions: [view],
              },
            ],
          },
        },
      },
    },
  });

  it("validates the optional specialist delivery and its originating Main Control turn", () => {
    const view = { ...permission, visibility: "status_only" };
    const delivery = {
      mainTurn: { ...turnA, targetAgentId: "main", turnId: "main-turn" },
      delegationId: "a",
      turn: turnA,
      conclusion: topic.delegations[0]!.conclusion,
    };
    const response = list(view, undefined, { currentSpecialistDelivery: delivery });
    expect(validateWSOutboundMessage(response)).toEqual({ success: true, data: response });
    expect(
      validateWSOutboundMessage(
        list(view, undefined, {
          currentSpecialistDelivery: {
            ...delivery,
            mainTurn: { ...delivery.mainTurn, sessionGeneration: "" },
          },
        }),
      ).success,
    ).toBe(false);
  });

  it("keeps normalized report IDs and extensible milestone phases at the wire boundary", () => {
    const view = { ...permission, visibility: "status_only" };
    const sourceMessageId = JSON.stringify([turnA.targetServerId, turnA.targetAgentId, "report"]);
    const reportCoverage = {
      ...topic.reportCoverage,
      reports: [{ ...topic.reportCoverage.reports[0], sourceMessageId }],
    };
    const milestone = {
      delegationId: "a",
      turn: turnA,
      observedAt: now,
      summary: "Report received",
      evidenceRef: evidence,
    };
    const milestones = [{ ...milestone, phase: "report_received" }, milestone];
    const response = list(view, undefined, { reportCoverage, milestones });
    expect(validateWSOutboundMessage(response)).toEqual({ success: true, data: response });
    expect(validateWSOutboundMessage(list(view)).success).toBe(true);
    expect(
      validateWSOutboundMessage(
        list(view, undefined, { milestones: [{ ...milestone, phase: "future_phase" }] }),
      ).success,
    ).toBe(true);
    expect(
      validateWSOutboundMessage(
        list(view, undefined, { milestones: [{ ...milestone, phase: "Bad phase" }] }),
      ).success,
    ).toBe(false);
    expect(
      validateWSOutboundMessage(
        list(view, undefined, {
          reportCoverage: {
            ...reportCoverage,
            reports: [{ ...reportCoverage.reports[0], sourceMessageId: "" }],
          },
        }),
      ).success,
    ).toBe(false);
    expect(
      validateWSOutboundMessage(list(view, undefined, { milestones: Array(17).fill(milestone) }))
        .success,
    ).toBe(false);
  });

  it("accepts old evidence entries and bounded images for fixed artifacts", () => {
    const response = (kind?: string, image?: unknown) => ({
      type: "session",
      message: {
        type: "workspace.topic.control.evidence.get.response",
        payload: {
          requestId: "evidence",
          result: {
            status: "ok",
            scope: topic.scope,
            delegationId: "a",
            evidenceRef: evidence,
            nextCursor: null,
            content: {
              kind: "entries",
              entries: [
                {
                  label: "Recorded evidence",
                  text: "Fixed preview",
                  ...(kind ? { kind } : {}),
                  ...(image ? { image } : {}),
                },
              ],
            },
          },
        },
      },
    });
    for (const kind of [undefined, "file", "diff", "screenshot"]) {
      const message = response(kind);
      expect(validateWSOutboundMessage(message)).toEqual({ success: true, data: message });
    }
    expect(validateWSOutboundMessage(response("live_link")).success).toBe(false);
    const image = { mimeType: "image/png", dataBase64: "AAAA" };
    expect(validateWSOutboundMessage(response("screenshot", image)).success).toBe(true);
    expect(
      validateWSOutboundMessage(response("screenshot", { ...image, mimeType: "image/svg+xml" }))
        .success,
    ).toBe(false);
    expect(
      validateWSOutboundMessage(
        response("screenshot", { ...image, dataBase64: "AAAA".repeat(32769) }),
      ).success,
    ).toBe(false);
    const artifact = { kind: "screenshot", label: "Capture", evidenceRef: evidence };
    const projection = (artifacts: unknown[]) =>
      list({ ...permission, visibility: "status_only" }, undefined, {
        reportCoverage: {
          ...topic.reportCoverage,
          reports: [{ ...topic.reportCoverage.reports[0], artifacts }],
        },
      });
    expect(validateWSOutboundMessage(projection([artifact])).success).toBe(true);
    expect(validateWSOutboundMessage(projection(Array(4).fill(artifact))).success).toBe(false);
    expect(
      validateWSOutboundMessage(
        projection([{ ...artifact, evidenceRef: { ...evidence, turnId: "" } }]),
      ).success,
    ).toBe(false);
  });

  it("validates the bounded source-only unlocated approval snapshot", () => {
    const view = { ...permission, visibility: "status_only" };
    const source = {
      targetServerId: "host",
      targetAgentId: "specialist",
      sourceRequestId: "request",
    };
    const response = list(view, { unlocatedPermissions: [source] });
    expect(validateWSOutboundMessage(response)).toEqual({ success: true, data: response });
    expect(
      validateWSOutboundMessage(
        list(view, { unlocatedPermissions: [{ ...source, targetServerId: "" }] }),
      ).success,
    ).toBe(false);
    expect(
      validateWSOutboundMessage(list(view, { unlocatedPermissions: Array(33).fill(source) }))
        .success,
    ).toBe(false);
  });

  it("validates separate A/B records and strips no type-relevant data from the fixed delivery", () => {
    const response = list({ ...permission, visibility: "status_only" });
    expect(validateWSOutboundMessage(response)).toEqual({ success: true, data: response });
    const actionable = {
      ...permission,
      visibility: "actionable",
      request: { id: permission.sourceRequestId, provider: "codex", kind: "tool", name: "read" },
      actions: [{ id: "once", label: "Approve once", behavior: "allow", scope: "request" }],
    };
    expect(validateWSOutboundMessage(list(actionable)).success).toBe(true);
    expect(
      validateWSOutboundMessage(list({ ...actionable, visibility: "status_only" })).success,
    ).toBe(false);
    expect(
      validateWSOutboundMessage(
        list({
          ...actionable,
          actions: [{ ...actionable.actions[0], scope: "session" }],
        }),
      ).success,
    ).toBe(false);
    expect(
      validateWSOutboundMessage(
        list({
          ...actionable,
          request: { ...actionable.request, metadata: { providerInternalId: "private-id" } },
        }),
      ).success,
    ).toBe(false);
  });

  it.each([
    ["list", { status: "stale_cursor" }],
    ["target.resolve", { status: "target_changed" }],
    ["input", { status: "steer_unavailable" }],
    ["stop", { status: "stale" }],
    ["withdraw", { status: "unknown" }],
    ["evidence.get", { status: "unavailable" }],
    [
      "permission.respond",
      { status: "already_resolved", revision: 2, decision: "allow", resolvedAt: now },
    ],
    [
      "subscription.set",
      {
        status: "ok",
        ...scope,
        subscriptionId: "source-sub",
        active: true,
        snapshotEpoch: "epoch",
        revision: 7,
      },
    ],
  ])("dispatches its own generated validator for %s", (operation, result) => {
    const response = {
      type: "session",
      message: {
        type: `workspace.topic.control.${operation}.response`,
        payload: { requestId: "request", result },
      },
    };
    expect(validateWSOutboundMessage(response).success).toBe(true);
    expect(
      validateWSOutboundMessage({
        ...response,
        message: {
          ...response.message,
          payload: { requestId: "request", result: { status: "invalid" } },
        },
      }).success,
    ).toBe(false);
  });

  it("checks access changes through the generated WebSocket boundary", () => {
    const parse = (topicKey: string, change: object) =>
      validateWSOutboundMessage({
        type: "session",
        message: {
          type: "workspace.topic.control.updated",
          payload: {
            ...scope,
            subscriptionId: "own-sub",
            snapshotEpoch: "epoch",
            revision: 0,
            topicKey,
            change,
          },
        },
      });
    for (const access of ["none", "read_only", "write"]) {
      expect(parse("*", { kind: "access_changed", access }).success).toBe(true);
    }
    expect(parse("*", { kind: "access_changed", access: "invalid" }).success).toBe(false);
    expect(parse("task:b", { kind: "access_changed", access: "none" }).success).toBe(false);
    expect(parse("*", { kind: "refresh" }).success).toBe(false);
    expect(
      parse("*", { kind: "access_changed", access: "read_only", sourceRequestIds: ["private"] })
        .success,
    ).toBe(false);
  });

  it.each([undefined, "read_only", "write", "none", "owner"])(
    "validates optional acknowledged access %s",
    (access) => {
      const response = {
        type: "session",
        message: {
          type: "workspace.topic.control.subscription.set.response",
          payload: {
            requestId: "subscribe",
            result: {
              status: "ok",
              ...scope,
              subscriptionId: "own-sub",
              active: true,
              snapshotEpoch: "epoch",
              revision: 1,
              ...(access === undefined ? {} : { access }),
            },
          },
        },
      };
      const parsed = validateWSOutboundMessage(response);
      if (access === "none" || access === "owner") expect(parsed.success).toBe(false);
      else expect(parsed).toEqual({ success: true, data: response });
    },
  );

  it("validates update references and accepts fields added by future hosts", () => {
    const updated = {
      type: "session",
      message: {
        type: "workspace.topic.control.updated",
        payload: {
          ...scope,
          subscriptionId: "own-sub",
          snapshotEpoch: "epoch",
          revision: 8,
          topicKey: "task:b",
          change: { kind: "refresh", sourceRequestIds: [permission.sourceRequestId] },
          futureOptional: true,
        },
      },
    };
    expect(validateWSOutboundMessage(updated).success).toBe(true);
    expect(
      validateWSOutboundMessage({
        ...updated,
        message: {
          ...updated.message,
          payload: { ...updated.message.payload, subscriptionId: "" },
        },
      }).success,
    ).toBe(false);
  });
});

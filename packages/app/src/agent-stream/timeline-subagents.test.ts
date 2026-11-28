// @vitest-environment jsdom

import {
  processAgentStreamEvent,
  processTimelineResponse,
  type ProcessTimelineResponseInput,
} from "@/timeline/session-stream-reducers";
import type { TopicAnchorSummary, WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import type { AgentToolCallData, ToolCallItem, UserMessageItem } from "@/types/stream";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  describeTimelineSubagentOptions,
  indexTimelineSubagents,
  resolveTimelineSubagentAction,
  useTimelineSubagentIndex,
} from "./timeline-subagents";

const serverId = "local";
const workspaceId = "workspace";
const mainAgentId = "main";
const date = "2026-11-28T12:00:00.000Z";
const localChild = { serverId, agentId: "child" };
const remoteChild = { serverId: "remote", agentId: "child" };

function prompt(
  id: string,
  seq: number,
  overrides: Partial<UserMessageItem> = {},
): UserMessageItem {
  return {
    kind: "user_message",
    id,
    text: "Run the checks",
    timestamp: new Date(date),
    timelineCursor: { epoch: "epoch", seq },
    ...overrides,
  };
}

function anchor(overrides: Partial<TopicAnchorSummary> = {}): TopicAnchorSummary {
  return {
    workspaceId,
    mainAgentId,
    topicKey: "msg:root",
    rootMessageId: "root",
    rootPromptText: "Run the checks",
    createdAt: date,
    updatedAt: date,
    ...overrides,
  };
}

function task(overrides: Partial<WorkspaceTaskSummary> = {}): WorkspaceTaskSummary {
  return {
    taskId: "task",
    title: "Checks",
    rootMessageId: "root",
    status: "in_progress",
    tier: "T2",
    participants: [],
    createdAt: date,
    updatedAt: date,
    ...overrides,
  };
}

function tool(
  name: string,
  output: unknown,
  message?: {
    rootMessageId?: string;
    taskId?: string;
    sender: { id: string; title?: string };
  },
  options: {
    callId?: string;
    turnId?: string;
    seq?: number;
    provider?: AgentToolCallData["provider"];
  } = {},
): ToolCallItem {
  return {
    kind: "tool_call",
    id: options.callId ?? name,
    turnId: options.turnId,
    timestamp: new Date(date),
    ...(options.seq === undefined ? {} : { timelineCursor: { epoch: "epoch", seq: options.seq } }),
    payload: {
      source: "agent",
      data: {
        provider: options.provider ?? "codex",
        callId: options.callId ?? name,
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: {}, output },
        ...(message ? { agentMessage: { event: "message", text: "Report", ...message } } : {}),
      },
    },
  };
}

function index(overrides: Partial<Parameters<typeof indexTimelineSubagents>[0]> = {}) {
  return indexTimelineSubagents({
    serverId,
    workspaceId,
    mainAgentId,
    timeline: [],
    coverage: { epoch: "epoch", startSeq: 1, endSeq: 6 },
    ...overrides,
  });
}

function dispatchTool(
  target: { serverId: string; agentId: string },
  rootMessageId: string,
  turnId: string,
  seq: number,
  options: { taskId?: string; messageId?: string } = {},
) {
  return tool(
    "paseo.create_agent",
    {
      topicDelegation: {
        ...target,
        rootMessageId,
        messageId: options.messageId ?? `dispatch-${target.serverId}-${target.agentId}`,
        taskId: options.taskId,
      },
    },
    undefined,
    { turnId, seq, callId: options.messageId ?? `call-${target.serverId}-${target.agentId}` },
  );
}

describe("timeline subagent actions", () => {
  it("requires a receipt and only attaches to the exact prompt ID", () => {
    const request = prompt("ui-id", 1, { messageId: "root", turnId: "turn" });
    const plainAnchor = anchor({ leadAgentId: "child", leadTitle: "Checker" });
    const anchorOnly = index({ timeline: [[request]], anchors: [plainAnchor] });
    expect(resolveTimelineSubagentAction(anchorOnly, request)).toBeUndefined();

    const indexed = index({
      anchors: [
        plainAnchor,
        anchor({ mainAgentId: "different-main", leadAgentId: "unrelated" }),
        anchor({ workspaceId: "other-workspace", leadAgentId: "unrelated" }),
      ],
      timeline: [[request, dispatchTool(localChild, "root", "turn", 2)]],
    });
    expect(resolveTimelineSubagentAction(indexed, request)).toMatchObject({
      kind: "open",
      target: { ...localChild, title: "Checker" },
    });
    expect(
      resolveTimelineSubagentAction(
        indexed,
        prompt("other", 3, { rootMessageId: "root", topicKey: "msg:root" }),
      ),
    ).toBeUndefined();
    expect(
      resolveTimelineSubagentAction(indexed, { ...request, sender: { id: "child" } }),
    ).toBeUndefined();
  });

  it("deduplicates by address and enriches only the children with receipts", () => {
    const request = prompt("root", 1, { turnId: "turn" });
    const localReceipt = dispatchTool(localChild, "root", "turn", 2, { taskId: "task" });
    const remoteReceipt = dispatchTool(remoteChild, "root", "turn", 3, { taskId: "task" });
    const indexed = index({
      timeline: [[request, localReceipt, remoteReceipt]],
      anchors: [
        anchor({
          taskId: "task",
          delegations: [
            {
              ...localChild,
              title: "Local child",
              messageId: "dispatch-local-child",
              updatedAt: date,
              status: "running",
            },
          ],
        }),
      ],
      tasks: [task({ participants: [localChild, remoteChild, { agentId: "unconfirmed" }] })],
    });
    expect(resolveTimelineSubagentAction(indexed, request)).toEqual({
      kind: "choose",
      targets: [{ ...localChild, title: "Local child" }, remoteChild],
    });
  });

  it("opens the current task lead ahead of the older anchor lead", () => {
    const request = prompt("root", 1, { turnId: "turn" });
    const indexed = index({
      anchors: [anchor({ taskId: "task", leadAgentId: "child", leadTitle: "Former lead" })],
      tasks: [task({ leadAgentId: "child", leadServerId: "remote", participants: [localChild] })],
      timeline: [
        [
          request,
          dispatchTool(localChild, "root", "turn", 2, { taskId: "task" }),
          dispatchTool(remoteChild, "root", "turn", 3, { taskId: "task" }),
        ],
      ],
    });
    expect(resolveTimelineSubagentAction(indexed, request)).toMatchObject({
      kind: "open",
      target: remoteChild,
    });
  });

  it("lists dispatched children when sibling tasks name different leads", () => {
    const request = prompt("root", 1, { turnId: "turn" });
    const indexed = index({
      tasks: [
        task({ leadAgentId: "child" }),
        task({ taskId: "sibling", leadAgentId: "child", leadServerId: "remote" }),
      ],
      timeline: [
        [
          request,
          dispatchTool(localChild, "root", "turn", 2, { taskId: "task" }),
          dispatchTool(remoteChild, "root", "turn", 3, { taskId: "sibling" }),
        ],
      ],
    });
    const result = resolveTimelineSubagentAction(indexed, request);
    expect(result?.kind).toBe("choose");
    expect(
      result?.kind === "choose" &&
        result.targets.map(({ serverId: targetServerId, agentId }) => [targetServerId, agentId]),
    ).toEqual([
      ["local", "child"],
      ["remote", "child"],
    ]);
  });

  it("keeps structured dispatches on hosts without topic lookup and ignores unresolved reports", () => {
    const request = prompt("local-item", 1, { clientMessageId: "client-id", turnId: "turn" });
    const receipt = { ...remoteChild, rootMessageId: "client-id", messageId: "dispatch" };
    const valid = tool(
      "mcp__paseo__create_agent",
      { structuredContent: { topicDelegation: receipt } },
      undefined,
      { turnId: "turn", seq: 2 },
    );
    const indexed = index({
      workspaceId: undefined,
      timeline: [
        [request, valid],
        [
          tool("agent_message", "free text", {
            rootMessageId: "client-id",
            sender: { id: "helper" },
          }),
          tool(
            "paseo.send_agent_prompt",
            {
              structuredContent: {
                success: false,
                topicDelegation: { ...receipt, agentId: "failed" },
              },
            },
            undefined,
            { turnId: "turn", seq: 3 },
          ),
          tool(
            "mcp__other__create_agent",
            {
              topicDelegation: { ...receipt, agentId: "external" },
            },
            undefined,
            { turnId: "turn", seq: 4 },
          ),
          tool("paseo.create_agent", "Dispatch acknowledged", undefined, {
            turnId: "turn",
            seq: 5,
          }),
        ],
      ],
    });
    expect(resolveTimelineSubagentAction(indexed, request)).toEqual({
      kind: "open",
      target: remoteChild,
    });
  });

  it("ignores failed dispatch receipts at every layer", () => {
    const request = prompt("root", 1, { turnId: "turn" });
    const receipt = { topicDelegation: { ...remoteChild, rootMessageId: "root", messageId: "d" } };

    for (const flag of ["success", "ok"]) {
      const failed = { [flag]: false };
      const outputs = {
        envelope: { ...failed, structuredContent: { result: receipt } },
        structuredContent: { structuredContent: { ...failed, result: receipt } },
        result: { structuredContent: { result: { ...failed, ...receipt } } },
      };

      for (const [layer, output] of Object.entries(outputs)) {
        for (const payload of [output, JSON.stringify(output)]) {
          const indexed = index({
            workspaceId: undefined,
            timeline: [
              [
                request,
                tool("paseo.create_agent", payload, undefined, { turnId: request.turnId, seq: 2 }),
              ],
            ],
          });
          expect(
            resolveTimelineSubagentAction(indexed, request),
            `${layer}.${flag} in ${typeof payload} output`,
          ).toBeUndefined();
        }
      }
    }
  });

  it("uses provider tool envelopes and rejects failures in each wrapped layer", () => {
    const request = prompt("root", 1, { turnId: "turn" });
    const receipt = {
      success: true,
      topicDelegation: { ...remoteChild, rootMessageId: "root", messageId: "d" },
    };
    const content = [{ type: "text", text: JSON.stringify(receipt) }];
    const resolve = (provider: AgentToolCallData["provider"], name: string, output: unknown) =>
      resolveTimelineSubagentAction(
        index({
          workspaceId: undefined,
          timeline: [
            [request, tool(name, output, undefined, { provider, turnId: request.turnId, seq: 2 })],
          ],
        }),
        request,
      );
    const open = { kind: "open", target: remoteChild };
    const envelopes = [
      ["claude", "mcp__paseo__send_agent_prompt", { output: receipt }],
      ["omp", "send_agent_prompt", { content, details: receipt }],
      [
        "claude",
        "mcp__paseo__send_agent_prompt",
        { output: { structuredContent: { result: receipt } } },
      ],
    ] as const;
    for (const [provider, name, output] of envelopes) {
      expect(resolve(provider, name, output), provider).toEqual(open);
    }

    for (const failure of [{ success: false }, { ok: false }, { isError: true }]) {
      const failedReceipt = { ...receipt, ...failure };
      const claudeTool = "mcp__paseo__send_agent_prompt";
      expect(resolve("claude", claudeTool, { ...failure, output: receipt })).toBeUndefined();
      expect(resolve("claude", claudeTool, { output: failedReceipt })).toBeUndefined();
      expect(
        resolve("claude", claudeTool, {
          output: { structuredContent: { ...failure, result: receipt } },
        }),
      ).toBeUndefined();
      expect(
        resolve("claude", claudeTool, { output: { structuredContent: { result: failedReceipt } } }),
      ).toBeUndefined();
      expect(
        resolve("omp", "send_agent_prompt", { ...failure, content, details: receipt }),
      ).toBeUndefined();
      expect(
        resolve("omp", "send_agent_prompt", { content, details: failedReceipt }),
      ).toBeUndefined();
    }

    expect(resolve("codex", "paseo.send_agent_prompt", { output: receipt })).toBeUndefined();
    expect(resolve("codex", "send_agent_prompt", { content, details: receipt })).toBeUndefined();
    expect(
      resolve("omp", "paseo.send_agent_prompt", { metadata: { content, details: receipt } }),
    ).toBeUndefined();
    expect(
      resolve("claude", "mcp__paseo__send_agent_prompt", { output: { output: receipt } }),
    ).toBeUndefined();
  });

  it("rejects a dispatch receipt beside an invalid explicit wrapper", () => {
    const request = prompt("root", 1, { turnId: "turn" });
    const receipt = { topicDelegation: { ...remoteChild, rootMessageId: "root", messageId: "d" } };
    const cases = [
      ["claude", "mcp__paseo__create_agent", { ...receipt, output: [] }],
      ["claude", "mcp__paseo__create_agent", { ...receipt, output: "{malformed" }],
      ["omp", "create_agent", { ...receipt, content: [], details: null }],
      ["omp", "create_agent", { ...receipt, details: [] }],
      ["codex", "paseo.create_agent", { ...receipt, structuredContent: [] }],
      ["codex", "paseo.create_agent", { structuredContent: { ...receipt, result: false } }],
    ] as const;

    for (const [provider, name, output] of cases) {
      const indexed = index({
        timeline: [[request, tool(name, output, undefined, { provider, turnId: "turn", seq: 2 })]],
      });
      expect(
        resolveTimelineSubagentAction(indexed, request),
        JSON.stringify(output),
      ).toBeUndefined();
    }
  });

  it.each([
    ["paseo_create_agent", false],
    ["paseo_send_agent_prompt", true],
  ] as const)("opens a child from a JSON receipt for OpenCode %s", (name, wrapped) => {
    const request = prompt("b", 1, { turnId: "turn" });
    const receipt = { topicDelegation: { ...remoteChild, rootMessageId: "b", messageId: "d" } };
    const output = wrapped ? { structuredContent: { success: true, ...receipt } } : receipt;
    const indexed = index({
      workspaceId: undefined,
      timeline: [
        [
          request,
          tool(name, JSON.stringify(output), undefined, {
            turnId: request.turnId,
            seq: 2,
            provider: "opencode",
          }),
        ],
      ],
    });
    expect(resolveTimelineSubagentAction(indexed, request)).toEqual({
      kind: "open",
      target: remoteChild,
    });
  });

  it.each([
    ["opencode", "paseo_create_agent"],
    ["claude", "mcp__paseo__create_agent"],
  ] as const)("reads create_agent summary headers from %s text receipts", (provider, name) => {
    const request = prompt("root", 1, { turnId: "turn" });
    const receipt = {
      success: true,
      availableModes: [{ id: "default" }],
      topicDelegation: { ...remoteChild, rootMessageId: "root", messageId: "dispatch" },
    };
    const headers = "availableModes_count=1\navailableModes_ids=default\n\n";
    const resolve = (text: string) =>
      resolveTimelineSubagentAction(
        index({
          workspaceId: undefined,
          timeline: [
            [
              request,
              tool(name, provider === "claude" ? { output: text } : text, undefined, {
                provider,
                turnId: request.turnId,
                seq: 2,
              }),
            ],
          ],
        }),
        request,
      );
    const json = JSON.stringify(receipt, null, 2);
    expect(resolve(headers + json)).toEqual({ kind: "open", target: remoteChild });
    expect(
      resolve(headers + JSON.stringify({ ...receipt, success: false }, null, 2)),
    ).toBeUndefined();
    expect(resolve(headers + JSON.stringify({ ...receipt, ok: false }, null, 2))).toBeUndefined();
    for (const text of [headers + "[]", headers + "{malformed", `Other text\n\n${json}`]) {
      expect(resolve(text)).toBeUndefined();
    }
  });

  it("retains the subagent index while a hidden tab's coverage advances", () => {
    const request = prompt("root", 1, { turnId: "turn" });
    const tail = [request, dispatchTool(localChild, "root", "turn", 2)];
    const head: readonly ToolCallItem[] = [];
    const coverage = { epoch: "epoch", startSeq: 1, endSeq: 1 };
    const { result, rerender, unmount } = renderHook(
      (props) =>
        useTimelineSubagentIndex({ ...props, enabled: true, serverId, mainAgentId, tail, head }),
      { initialProps: { active: true, coverage } },
    );
    const initialIndex = result.current!;
    expect(resolveTimelineSubagentAction(initialIndex, request)).toBeUndefined();

    rerender({ active: false, coverage });
    const latestCoverage = { ...coverage, endSeq: 2 };
    rerender({ active: false, coverage: latestCoverage });
    expect(result.current).toBe(initialIndex);

    rerender({ active: true, coverage: latestCoverage });
    expect(result.current).not.toBe(initialIndex);
    expect(resolveTimelineSubagentAction(result.current!, request)).toEqual({
      kind: "open",
      target: localChild,
    });
    unmount();
  });

  it.each(["{malformed", "null", "[]", '{"topicDelegation":{"agentId":"child"}}'])(
    "ignores a string without a valid dispatch receipt (%s)",
    (output) => {
      const request = prompt("b", 1, { turnId: "turn" });
      const indexed = index({
        timeline: [
          [
            request,
            tool("paseo_create_agent", output, undefined, {
              turnId: request.turnId,
              seq: 2,
              provider: "opencode",
            }),
          ],
        ],
      });
      expect(resolveTimelineSubagentAction(indexed, request)).toBeUndefined();
    },
  );

  it("moves a dispatch, its linked report, and its task membership to the exact live prompt", () => {
    const first = prompt("first", 1, { turnId: "first-turn" });
    const live = prompt("live", 3, {
      turnId: "live-turn",
      clientMessageId: "live-submission",
      rootMessageId: "first",
    });
    const checker = { agentId: "checker", serverId };
    const dispatch = {
      ...checker,
      rootMessageId: "first",
      messageId: "live-dispatch",
      taskId: "task",
    };
    const indexed = index({
      anchors: [
        anchor({
          taskId: "task",
          rootMessageId: "first",
          leadAgentId: checker.agentId,
          leadTitle: "Checker",
          delegations: [
            {
              ...dispatch,
              updatedAt: date,
              status: "completed",
              reportIds: ["report"],
              turnId: "child-turn",
            },
          ],
        }),
      ],
      tasks: [
        task({ rootMessageId: "first", leadAgentId: checker.agentId, participants: [checker] }),
      ],
      timeline: [
        [
          first,
          tool(
            "paseo.create_agent",
            {
              topicDelegation: {
                ...localChild,
                rootMessageId: "first",
                messageId: "first-dispatch",
              },
            },
            undefined,
            { turnId: "first-turn", seq: 2 },
          ),
        ],
        [
          live,
          tool(
            "paseo.send_agent_prompt",
            { structuredContent: { topicDelegation: dispatch } },
            undefined,
            { turnId: "live-turn", seq: 4 },
          ),
          tool(
            "agent_message",
            null,
            { rootMessageId: "first", sender: { id: checker.agentId } },
            { callId: "paseo-agent-message:report", turnId: "report-arrival-turn" },
          ),
        ],
      ],
    });
    expect(resolveTimelineSubagentAction(indexed, first)).toEqual({
      kind: "open",
      target: localChild,
    });
    expect(resolveTimelineSubagentAction(indexed, live)).toMatchObject({
      kind: "open",
      target: { ...checker, title: "Checker" },
    });
  });

  it("keeps separate dispatches to the same child in their two actual turns on a workspace without a topic", () => {
    const first = prompt("first", 1, { turnId: "first-turn" });
    const live = prompt("live", 3, { turnId: "live-turn", rootMessageId: "first" });
    const indexed = index({
      timeline: [
        [
          first,
          tool(
            "paseo.create_agent",
            {
              topicDelegation: {
                ...localChild,
                rootMessageId: "first",
                messageId: "first-dispatch",
              },
            },
            undefined,
            { turnId: "first-turn", seq: 2 },
          ),
        ],
        [
          live,
          tool(
            "paseo.send_agent_prompt",
            {
              topicDelegation: {
                ...localChild,
                rootMessageId: "first",
                messageId: "live-dispatch",
              },
            },
            undefined,
            { turnId: "live-turn", seq: 4 },
          ),
        ],
      ],
    });
    for (const item of [first, live]) {
      expect(resolveTimelineSubagentAction(indexed, item)).toEqual({
        kind: "open",
        target: localChild,
      });
    }
  });

  it("hides an ambiguous dispatch before and after real history window merging", () => {
    const turnId = "shared-turn";
    const first = prompt("first", 1, { turnId: "first-turn" });
    const second = prompt("second", 3, { turnId, rootMessageId: first.id });
    const followup = prompt("followup", 5, { turnId, rootMessageId: first.id });
    const dispatchA = dispatchTool(localChild, first.id, "first-turn", 2);
    const dispatchB = dispatchTool(remoteChild, first.id, turnId, 6);
    const currentTail = [first, dispatchA, second, dispatchB, followup];
    const merged = processTimelineResponse({
      currentTail,
      currentHead: [],
      currentCursor: { epoch: "epoch", startSeq: 1, endSeq: 6 },
      isInitializing: false,
      hasActiveInitDeferred: false,
      initRequestDirection: "tail",
      sendingClientMessageIds: [],
      payload: {
        agentId: mainAgentId,
        direction: "before",
        projection: "projected",
        reset: false,
        epoch: "epoch",
        window: { minSeq: 0, maxSeq: 6, nextSeq: 7 },
        startCursor: { seq: 0 },
        endCursor: { seq: 0 },
        hasOlder: false,
        hasNewer: true,
        mergeWindow: true,
        error: null,
        entries: [
          {
            seqStart: 0,
            seqEnd: 0,
            provider: "codex",
            timestamp: date,
            item: { type: "user_message", messageId: "older", text: "Older" },
          },
        ],
      },
    });
    expect(merged.tail.slice(-2)).toEqual([followup, dispatchB]);
    const withoutC = index({ timeline: [[first, dispatchA, second, dispatchB]] });
    expect(resolveTimelineSubagentAction(withoutC, second)).toEqual({
      kind: "open",
      target: remoteChild,
    });
    for (const timeline of [[currentTail], [merged.tail, merged.head]]) {
      const indexed = index({ timeline });
      expect(resolveTimelineSubagentAction(indexed, first)).toEqual({
        kind: "open",
        target: localChild,
      });
      expect(resolveTimelineSubagentAction(indexed, second)).toBeUndefined();
      expect(resolveTimelineSubagentAction(indexed, followup)).toBeUndefined();
    }
  });

  it("does not attach a dispatch to C when its known tool start follows a clipped turn prefix", () => {
    const turnId = "shared-turn";
    const b = prompt("b", 3, { turnId });
    const c = prompt("c", 5, { turnId });
    const dispatch = {
      ...dispatchTool(remoteChild, "earlier-root", turnId, 7),
      toolStartCursor: { epoch: "epoch", seq: 6 },
    };
    const clipped = index({
      timeline: [[c, dispatch]],
      coverage: { epoch: "epoch", startSeq: 5, endSeq: 7 },
    });
    expect(resolveTimelineSubagentAction(clipped, c)).toBeUndefined();

    const complete = index({
      timeline: [[b, c, dispatch]],
      coverage: { epoch: "epoch", startSeq: 3, endSeq: 7, turnBoundarySeq: 3 },
    });
    expect(resolveTimelineSubagentAction(complete, b)).toBeUndefined();
    expect(resolveTimelineSubagentAction(complete, c)).toBeUndefined();
  });

  it.each(["completed", "running"] as const)(
    "uses the tool start when a late %s item page follows the live completion",
    (olderStatus) => {
      const turnId = "shared-turn";
      const userEntry = (messageId: string, seq: number, entryTurnId = turnId) => ({
        turnId: entryTurnId,
        seqStart: seq,
        seqEnd: seq,
        provider: "codex",
        timestamp: date,
        item: { type: "user_message" as const, messageId, text: messageId },
      });
      const toolEntry = {
        type: "tool_call" as const,
        callId: "dispatch",
        name: "paseo.create_agent",
        status: "completed" as const,
        detail: {
          type: "unknown" as const,
          input: {},
          output: {
            topicDelegation: { ...remoteChild, rootMessageId: "original", messageId: "dispatch" },
          },
        },
        error: null,
      };
      const initialInput: ProcessTimelineResponseInput = {
        currentTail: [],
        currentHead: [],
        currentCursor: undefined,
        isInitializing: true,
        hasActiveInitDeferred: false,
        initRequestDirection: "tail",
        sendingClientMessageIds: [],
        payload: {
          agentId: mainAgentId,
          direction: "tail",
          projection: "projected",
          reset: false,
          epoch: "epoch",
          window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
          startCursor: { seq: 5 },
          endCursor: { seq: 5 },
          hasOlder: true,
          hasNewer: false,
          entries: [userEntry("followup", 5)],
          error: null,
        },
      };
      const page = processTimelineResponse(initialInput);
      const live = processAgentStreamEvent({
        event: { type: "timeline", provider: "codex", turnId, item: toolEntry },
        epoch: "epoch",
        seq: 6,
        currentTail: page.tail,
        currentHead: page.head,
        currentCursor: page.cursor ?? undefined,
        timestamp: new Date(date),
      });
      expect(live.cursor).toMatchObject({ startSeq: 5, endSeq: 6 });
      const followup = prompt("followup", 5, { turnId });
      for (const coverage of [live.cursor!, { ...live.cursor!, epoch: "old-epoch" }, undefined]) {
        const indexed = index({ timeline: [live.tail, live.head], coverage });
        expect(resolveTimelineSubagentAction(indexed, followup)).toBeUndefined();
      }

      for (const mergeWindow of olderStatus === "running" ? [false] : [false, true]) {
        const olderTool =
          olderStatus === "running"
            ? { ...toolEntry, status: olderStatus, detail: { ...toolEntry.detail, output: null } }
            : toolEntry;
        const repaired = processTimelineResponse({
          ...initialInput,
          currentTail: live.tail,
          currentHead: live.head,
          currentCursor: live.cursor ?? undefined,
          isInitializing: false,
          payload: {
            ...initialInput.payload,
            direction: "before",
            mergeWindow,
            startCursor: { seq: 2 },
            endCursor: { seq: mergeWindow ? 6 : 4 },
            window: { minSeq: 1, maxSeq: 6, nextSeq: 7 },
            entries: [
              userEntry("previous", 2, "previous-turn"),
              userEntry("original", 3),
              {
                seqStart: 4,
                seqEnd: olderStatus === "running" ? 4 : 6,
                provider: "codex",
                timestamp: date,
                turnId,
                item: olderTool,
              },
              ...(mergeWindow ? [userEntry("followup", 5)] : []),
            ],
          },
        });
        expect(repaired.tail.filter((item) => item.kind === "tool_call")).toEqual([
          expect.objectContaining({
            toolStartCursor: { epoch: "epoch", seq: 4 },
            timelineCursor: { epoch: "epoch", seq: 6 },
          }),
        ]);
        const indexed = index({
          timeline: [repaired.tail, repaired.head],
          coverage: repaired.cursor ?? undefined,
        });
        expect(resolveTimelineSubagentAction(indexed, prompt("original", 3, { turnId }))).toEqual({
          kind: "open",
          target: remoteChild,
        });
        expect(resolveTimelineSubagentAction(indexed, followup)).toBeUndefined();
      }

      for (const wholeTurnPage of [false, true]) {
        const original = prompt("original", 3, { turnId });
        const loaded = processTimelineResponse({
          ...initialInput,
          wholeTurnPage,
          payload: {
            ...initialInput.payload,
            startCursor: { seq: 3 },
            entries: [
              userEntry(original.id, 3),
              {
                turnId,
                seqStart: 4,
                seqEnd: 5,
                provider: "codex",
                timestamp: date,
                item: { type: "assistant_message", text: "Dispatching" },
              },
            ],
          },
        });
        const completed = processAgentStreamEvent({
          event: { type: "timeline", provider: "codex", turnId, item: toolEntry },
          epoch: "epoch",
          seq: 6,
          currentTail: loaded.tail,
          currentHead: loaded.head,
          currentCursor: loaded.cursor ?? undefined,
          timestamp: new Date(date),
        });
        const indexed = index({
          timeline: [completed.tail, completed.head],
          coverage: completed.cursor!,
        });
        expect(resolveTimelineSubagentAction(indexed, original)).toEqual(
          wholeTurnPage ? { kind: "open", target: remoteChild } : undefined,
        );
      }
    },
  );

  it("keeps a taskless report and its inherited anchor hidden until the dispatch page arrives", () => {
    const first = prompt("first", 1, { turnId: "first-turn" });
    const second = prompt("second", 3, { turnId: "second-turn", rootMessageId: first.id });
    const child = { agentId: "child-b", serverId };
    const dispatchA = dispatchTool(localChild, first.id, first.turnId!, 2);
    const dispatchB = dispatchTool(child, first.id, second.turnId!, 4, { messageId: "dispatch-b" });
    const reportB = tool(
      "agent_message",
      null,
      { rootMessageId: first.id, sender: { id: child.agentId, title: "Report sender" } },
      { callId: "paseo-agent-message:report-b", turnId: "report-turn", seq: 5 },
    );
    const inherited = anchor({
      rootMessageId: first.id,
      topicKey: "msg:first",
      leadAgentId: child.agentId,
      delegations: [
        {
          ...child,
          messageId: "dispatch-b",
          reportIds: ["report-b"],
          updatedAt: date,
          status: "completed",
        },
      ],
    });
    const waiting = index({ timeline: [[first, dispatchA, reportB]] });
    const missing = index({
      anchors: [inherited],
      timeline: [[first, dispatchA, second, reportB]],
    });
    const linked = index({
      anchors: [inherited],
      timeline: [[first, dispatchA, second, dispatchB, reportB]],
    });
    for (const indexed of [waiting, missing, linked]) {
      expect(resolveTimelineSubagentAction(indexed, first)).toEqual({
        kind: "open",
        target: localChild,
      });
    }
    for (const indexed of [waiting, missing]) {
      expect(resolveTimelineSubagentAction(indexed, second)).toBeUndefined();
    }
    expect(resolveTimelineSubagentAction(linked, second)).toMatchObject({
      kind: "open",
      target: { ...child, title: "Report sender" },
    });
  });
});

describe("timeline subagent option descriptions", () => {
  it("shows host names for duplicate titles and adds a short distinguishing ID on the same host", () => {
    const descriptions = describeTimelineSubagentOptions(
      [
        { serverId, agentId: "alpha12345678" },
        { serverId, agentId: "bravo12345678" },
        { serverId: "remote", agentId: "alpha12345678" },
        { serverId, agentId: "unique" },
      ],
      ["Checker", "Checker", "Checker", "Reviewer"],
      new Map([
        [serverId, "Laptop"],
        ["remote", "Office"],
      ]),
    );
    expect(descriptions).toEqual([
      "Laptop · …a12345678",
      "Laptop · …o12345678",
      "Office",
      undefined,
    ]);
  });

  it("distinguishes matching host labels even if hosts have the same agent ID", () => {
    expect(
      describeTimelineSubagentOptions(
        [localChild, remoteChild],
        ["Checker", "Checker"],
        new Map([
          [serverId, "Laptop"],
          ["remote", "Laptop"],
        ]),
      ),
    ).toEqual(["Laptop (local)", "Laptop (remote)"]);
  });
});

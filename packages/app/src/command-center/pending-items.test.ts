import { expect, it, vi } from "vitest";
import type { HostedDurableItem } from "@/durable-items/model";
import type { HostedWorkspaceTodoItem } from "@/todos/model";
import type { TopicControlSnapshot, TopicControlView } from "@getpaseo/protocol/topic-control";
import {
  buildPendingContributions,
  locatePendingPermission,
  type PendingPermissionSource,
} from "./pending-items";
import { buildContributionSections } from "./results";

it("finds pending work across hosts and opens the exact source when IDs repeat", () => {
  const decision: HostedDurableItem["item"] = {
    workspaceId: "work",
    requestId: "same",
    sourceAgentId: "agent",
    sourceTurnId: "turn",
    title: "Approve release",
    kind: "authorization",
    status: "pending",
    createdAt: "2026-11-27T00:00:00.000Z",
    evidence: [],
    revision: 0,
  };
  const openDurable = vi.fn();
  const openTodo = vi.fn();
  const todo = {
    serverId: "host-b",
    item: { workspaceId: "work", todoId: "same", title: "Book review", status: "pending" },
  } as HostedWorkspaceTodoItem;
  const pending = buildPendingContributions({
    durableItems: [
      { serverId: "host-a", item: decision },
      { serverId: "host-b", item: decision },
      { serverId: "host-b", item: { ...decision, requestId: "retired-dec", kind: "decision" } },
      { serverId: "host-b", item: { ...decision, requestId: "retired-acc", kind: "acceptance" } },
    ],
    todos: [todo, { ...todo, item: { ...todo.item, status: "completed" } }],
    title: "Needs my attention",
    workspaceLabel: (serverId, workspaceId) => `${serverId} ${workspaceId}`,
    openDurable,
    openTodo,
  });
  expect(new Set(pending.map(({ id }) => id)).size).toBe(3);
  const picked = buildContributionSections(pending, "release host-b")[0]!.results;
  expect(picked).toHaveLength(1);
  picked[0]!.run();
  expect(openDurable).toHaveBeenCalledExactlyOnceWith({ serverId: "host-b", item: decision });
  buildContributionSections(pending, "book review")[0]!.results[0]!.run();
  expect(openTodo).toHaveBeenCalledExactlyOnceWith(todo);
});

const permission: PendingPermissionSource = {
  serverId: "host-b",
  workspaceId: "other-workspace",
  agentId: "specialist",
  request: { id: "same", provider: "codex", kind: "tool", name: "Run tool" },
};

it("offers one permission entry per host, specialist and request", () => {
  const onHostA = { ...permission, serverId: "host-a" };
  const openPermission = vi.fn();
  const contributions = buildPendingContributions({
    durableItems: [],
    todos: [],
    permissions: [permission, onHostA, permission],
    title: "Needs my attention",
    workspaceLabel: (serverId, workspaceId) => `${serverId} ${workspaceId}`,
    openDurable: vi.fn(),
    openTodo: vi.fn(),
    openPermission,
  });
  expect(contributions).toHaveLength(2);
  const result = buildContributionSections(contributions, "run tool host-b")[0]!.results[0]!;
  result.run();
  expect(openPermission).toHaveBeenCalledExactlyOnceWith(permission);
});

it("locates a unique current permission across pages and falls back on ambiguity or stale data", async () => {
  const scope = { workspaceId: "other-workspace", mainAgentId: "main" };
  const time = new Date(0).toISOString();
  function topic(topicKey: string, targetServerId: string, targetAgentId = permission.agentId) {
    const turn = { targetServerId, targetAgentId, sessionGeneration: "session", turnId: "turn" };
    return {
      scope: { ...scope, topicKey, rootMessageId: topicKey.slice(4) },
      permissions: [
        {
          state: "pending",
          visibility: "status_only",
          delegationId: "delegation",
          turn,
          sourceRequestId: permission.request.id,
          requestedAt: time,
          revision: 1,
        },
      ],
      delegations: [
        { delegationId: "delegation", recipient: turn, state: "waiting_permission", turn },
      ],
    } satisfies Pick<TopicControlView, "scope" | "permissions" | "delegations">;
  }
  const exact = topic("msg:original", "host-b");
  const distractors = [
    topic("msg:other-host", "host-a"),
    topic("msg:other-agent", "host-b", "different"),
  ];
  const page = (
    topics: ReturnType<typeof topic>[],
    revision: number,
    nextCursor: string | null = null,
  ) => ({
    result: {
      status: "ok" as const,
      snapshot: {
        ...scope,
        snapshotEpoch: "epoch",
        revision,
        nextCursor,
        topics: topics.map((view) => ({
          ...view,
          revision,
          inputs: [],
          milestones: [],
          reportCoverage: { revision, required: 0, received: 0, reports: [] },
          acceptance: { state: "not_requested" },
        })),
      } satisfies TopicControlSnapshot,
    },
    requestId: "list",
  });
  const listWorkspaceTopicControl = vi.fn();
  const scopes = [{ ...scope, serverId: "host-b", client: { listWorkspaceTopicControl } }];
  listWorkspaceTopicControl
    .mockResolvedValueOnce(page(distractors, 1, "next"))
    .mockResolvedValueOnce(page([exact], 1));
  await expect(locatePendingPermission(permission, scopes)).resolves.toEqual({
    ...exact.scope,
    serverId: "host-b",
    requestKey: '["host-b","specialist","same"]',
  });
  expect(listWorkspaceTopicControl).toHaveBeenLastCalledWith({ ...scope, cursor: "next" });

  listWorkspaceTopicControl.mockResolvedValueOnce(
    page([exact, topic("msg:ambiguous", "host-b")], 1),
  );
  await expect(locatePendingPermission(permission, scopes)).resolves.toBeUndefined();

  listWorkspaceTopicControl
    .mockResolvedValueOnce(page(distractors, 1, "next"))
    .mockResolvedValueOnce(page([exact], 2));
  await expect(locatePendingPermission(permission, scopes)).resolves.toBeUndefined();
});

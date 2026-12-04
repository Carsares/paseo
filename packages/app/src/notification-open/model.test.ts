import { describe, expect, it } from "vitest";
import {
  createNotificationOpenRouter,
  parseNotificationOpenTarget,
  parseNotificationTopicCoordinates,
  parsePermissionAttentionKey,
  resolveNotificationOpenAgentTarget,
} from "./model";
import type { NotificationOpenSource, NotificationTap } from "./source";

class FakeSource implements NotificationOpenSource {
  listeners = new Set<(tap: NotificationTap) => void>();
  acknowledged: string[] = [];
  launchReads = 0;
  constructor(readonly launch: NotificationTap | null) {}
  subscribe(onTap: (tap: NotificationTap) => void) {
    this.listeners.add(onTap);
    return () => {
      this.listeners.delete(onTap);
    };
  }
  async takeLaunchTap() {
    this.launchReads++;
    return this.launch;
  }
  acknowledge(tap: NotificationTap) {
    this.acknowledged.push(tap.id);
  }
  tap(tap: NotificationTap) {
    for (const listener of this.listeners) listener(tap);
  }
}
const launch: NotificationTap = {
  id: "one",
  data: { serverId: "host", workspaceId: "stale", agentId: "agent" },
};
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("notification open", () => {
  it.each([
    [undefined, null],
    [null, null],
    [[], null],
    [{ agentId: "a" }, null],
    [{ serverId: " " }, null],
    [{ serverId: " h " }, { kind: "host", serverId: "h" }],
    [
      { serverId: "h", agentId: "a" },
      { kind: "agent", serverId: "h", agentId: "a" },
    ],
    [
      { serverId: "h", workspaceId: "stale", agentId: "a" },
      { kind: "agent", serverId: "h", agentId: "a" },
    ],
    [
      { serverId: "h", workspaceId: "w", terminalId: "t", agentId: "a" },
      { kind: "terminal", serverId: "h", workspaceId: "w", terminalId: "t" },
    ],
    [
      {
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:a",
        reason: "finished",
        topicAttention: { kind: "report", entryId: "report-a" },
      },
      {
        kind: "agent",
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:a",
        attention: { kind: "reply", itemId: "thread:report-a" },
      },
    ],
    [
      {
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:b",
        reason: "permission",
        topicAttention: {
          kind: "permission",
          targetAgentId: "specialist",
          sourceRequestId: "req-b",
        },
      },
      {
        kind: "agent",
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:b",
        attention: { kind: "permission", requestKey: '["h","specialist","req-b"]' },
      },
    ],
    [
      {
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:c",
        reason: "finished",
        topicAttention: { kind: "report" },
      },
      { kind: "agent", serverId: "h", workspaceId: "w", agentId: "main", topicKey: "task:c" },
    ],
    [
      {
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:a",
        reason: "finished",
        topicAttention: { kind: "report", entryId: "thread:report-a" },
      },
      {
        kind: "agent",
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:a",
        attention: { kind: "reply", itemId: "thread:report-a" },
      },
    ],
    [
      {
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        reason: "permission",
        topicAttention: {
          kind: "permission",
          targetAgentId: "main",
          sourceRequestId: "req-direct",
        },
      },
      {
        kind: "agent",
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        attention: { kind: "permission", requestKey: '["h","main","req-direct"]' },
      },
    ],
    [
      {
        serverId: "h",
        workspaceId: "w",
        agentId: "mc-1",
        topicKey: "task:T-1",
        todoId: "todo-1",
        reason: "todo_due",
      },
      {
        kind: "todo_due",
        serverId: "h",
        workspaceId: "w",
        agentId: "mc-1",
        topicKey: "task:T-1",
        todoId: "todo-1",
      },
    ],
  ])("parses %j", (data, expected) => {
    expect(parseNotificationOpenTarget(data)).toEqual(expected);
  });

  function setup(whenReadyToNavigate = () => Promise.resolve()) {
    const source = new FakeSource(launch);
    const agents: unknown[] = [];
    const routes: string[] = [];
    const terminals: unknown[] = [];
    const router = createNotificationOpenRouter({
      source,
      openAgent: (target) => {
        agents.push(target);
      },
      openTerminal: (target) => {
        terminals.push(target);
      },
      openRoute: (route) => {
        routes.push(route);
      },
      whenReadyToNavigate,
    });
    return { source, agents, routes, terminals, router };
  }

  it("hands two finished notifications for the same Main Control to their own topics", async () => {
    const { source, agents, router } = setup();
    const stop = router.start();
    await flush();
    for (const topicKey of ["task:a", "task:b"]) {
      source.tap({
        id: topicKey,
        data: {
          reason: "finished",
          serverId: "host",
          agentId: "main",
          workspaceId: "work",
          topicKey,
        },
      });
    }
    await flush();
    expect(agents.slice(1)).toEqual([
      { serverId: "host", workspaceId: "work", agentId: "main", topicKey: "task:a" },
      { serverId: "host", workspaceId: "work", agentId: "main", topicKey: "task:b" },
    ]);
    stop();
  });

  it("takes the launch tap once across remounts", async () => {
    const { source, agents, router } = setup();
    router.start()();
    const stop = router.start();
    await flush();
    expect(source.launchReads).toBe(1);
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    stop();
  });

  it("ignores listener replay of the launch tap after remount", async () => {
    const { source, agents, router } = setup();
    const stop = router.start();
    await flush();
    stop();
    const stopAgain = router.start();
    source.tap(launch);
    await flush();
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    expect(source.acknowledged).toEqual(["one"]);
    stopAgain();
  });

  it("waits for readiness before dispatch and acknowledgement", async () => {
    let ready = () => {};
    const readiness = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const { source, agents, router } = setup(() => readiness);
    const stop = router.start();
    await flush();
    expect(agents).toEqual([]);
    expect(source.acknowledged).toEqual([]);
    ready();
    await flush();
    expect(agents).toEqual([{ serverId: "host", agentId: "agent" }]);
    expect(source.acknowledged).toEqual(["one"]);
    stop();
  });

  it("acknowledges each distinct tap including invalid targets", async () => {
    const { source, agents, router } = setup();
    const stop = router.start();
    await flush();
    source.tap({ id: "two", data: { serverId: "host", agentId: "second" } });
    source.tap({ id: "invalid", data: undefined });
    await flush();
    expect(agents).toEqual([
      { serverId: "host", agentId: "agent" },
      { serverId: "host", agentId: "second" },
    ]);
    expect(source.acknowledged).toEqual(["one", "two", "invalid"]);
    stop();
  });

  it("dispatches terminals and hosts through their navigation capabilities", async () => {
    const { source, routes, terminals, router } = setup();
    const stop = router.start();
    source.tap({
      id: "terminal",
      data: { serverId: "host", workspaceId: "ws", terminalId: "term" },
    });
    source.tap({ id: "host", data: { serverId: "host" } });
    await flush();
    expect(routes).toEqual(["/h/host"]);
    expect(terminals).toEqual([
      { kind: "terminal", serverId: "host", workspaceId: "ws", terminalId: "term" },
    ]);
    stop();
  });

  it("extracts structured task/root coordinates and permission attention keys", () => {
    expect(parseNotificationTopicCoordinates("task:T-99")).toEqual({ taskId: "T-99" });
    expect(parseNotificationTopicCoordinates("msg:root-42")).toEqual({ rootMessageId: "root-42" });
    expect(parseNotificationTopicCoordinates("task: ")).toEqual({});
    expect(parseNotificationTopicCoordinates(undefined)).toEqual({});
    expect(parsePermissionAttentionKey('["host-1","agent-2","req-7"]')).toEqual({
      serverId: "host-1",
      targetAgentId: "agent-2",
      sourceRequestId: "req-7",
    });
    expect(parsePermissionAttentionKey("invalid-json")).toBeNull();
    expect(parsePermissionAttentionKey('["host-1","agent-2",""]')).toBeNull();
  });

  it("routes permission notifications to the owning targetAgentId on the same server and rejects cross-server mismatches", () => {
    expect(
      resolveNotificationOpenAgentTarget({
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:b",
        attention: { kind: "permission", requestKey: '["h","specialist","req-b"]' },
      }),
    ).toEqual({
      serverId: "h",
      workspaceId: "w",
      agentId: "specialist",
      topicKey: "task:b",
      attention: { kind: "permission", requestKey: '["h","specialist","req-b"]' },
    });

    // Cross-server mismatch must never redirect across hosts or keep the foreign permission key.
    expect(
      resolveNotificationOpenAgentTarget({
        serverId: "h-local",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:b",
        attention: { kind: "permission", requestKey: '["h-other","specialist","req-b"]' },
      }),
    ).toEqual({
      serverId: "h-local",
      workspaceId: "w",
      agentId: "main",
      topicKey: "task:b",
    });

    // Report notifications stay on Main Control.
    expect(
      resolveNotificationOpenAgentTarget({
        serverId: "h",
        workspaceId: "w",
        agentId: "main",
        topicKey: "task:a",
        attention: { kind: "reply", itemId: "thread:report-a" },
      }),
    ).toEqual({
      serverId: "h",
      workspaceId: "w",
      agentId: "main",
      topicKey: "task:a",
      attention: { kind: "reply", itemId: "thread:report-a" },
    });
  });
});

import { describe, expect, it } from "vitest";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import { queryClient } from "@/data/query-client";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import { workspaceTopicEntriesQueryKey } from "@/topic-threads/queries";
import {
  areSidebarAttentionItemsEqual,
  canMarkSidebarAttentionRead,
  isConfirmedUnreadConclusion,
  selectSidebarUnreadConclusions,
  type SidebarAttentionItem,
  type SidebarAttentionSession,
} from "./sidebar-unread-conclusions";

function agent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    status: "idle",
    title: null,
    workspaceId: "ws-1",
    parentAgentId: null,
    archivedAt: null,
    background: false,
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: new Date("2026-01-01T00:00:10Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  } as Agent;
}

function workspace(overrides: Partial<WorkspaceDescriptor> & { id: string }): WorkspaceDescriptor {
  return {
    projectDisplayName: "Paseo",
    projectCustomName: null,
    name: `Workspace ${overrides.id}`,
    title: null,
    archivingAt: null,
    ...overrides,
  } as WorkspaceDescriptor;
}

function session(
  agents: Agent[],
  workspaces: WorkspaceDescriptor[] = [workspace({ id: "ws-1" })],
): SidebarAttentionSession {
  return {
    agents: new Map(agents.map((entry) => [entry.id, entry])),
    workspaces: new Map(workspaces.map((entry) => [entry.id, entry])),
  };
}

function ids(sessions: Record<string, SidebarAttentionSession>): string[] {
  return selectSidebarUnreadConclusions(sessions).map((item) => `${item.serverId}/${item.agentId}`);
}

describe("selectSidebarUnreadConclusions", () => {
  it("projects a loaded topic conclusion and excludes cold-start navigation-only and old-host bare finished main entries", () => {
    const main = agent({
      id: "topic-main",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const scope = { workspaceId: "ws-1", mainAgentId: main.id };
    const key = workspaceTopicReadQueryKey("host", scope.workspaceId, scope.mainAgentId);
    const sessions = {
      host: {
        ...session([main]),
        serverInfo: {
          features: { workspaceTopicReadState: true },
        } as SidebarAttentionSession["serverInfo"],
        agentStreamTail: new Map<string, StreamItem[]>([
          [
            main.id,
            [
              {
                kind: "user_message",
                id: "prompt",
                messageId: "question",
                text: "Original question",
                timestamp: new Date(1000),
                timelineCursor: { epoch: "one", seq: 1 },
              },
              {
                kind: "assistant_message",
                id: "answer",
                text: "Final answer",
                timestamp: new Date(2000),
                timelineCursor: { epoch: "one", seq: 2 },
              },
            ],
          ],
        ]),
      },
      "old-host": {
        ...session([main]),
        serverInfo: {
          features: { workspaceTopicReadState: false },
        } as SidebarAttentionSession["serverInfo"],
      },
    };
    try {
      const cold = selectSidebarUnreadConclusions(sessions);
      expect(cold).toEqual([]);
      expect(
        canMarkSidebarAttentionRead({
          ...cold[0]!,
          kind: "finished",
          navigationOnly: true,
        } as SidebarAttentionItem),
      ).toBe(false);

      queryClient.setQueryData(key, {
        ...scope,
        watermarkEpoch: "one",
        watermarkSeq: 1,
        watermarkTimestampMs: 0,
        topics: [],
        revision: 2,
      });
      const loaded = selectSidebarUnreadConclusions(sessions);
      expect(loaded).toEqual([
        expect.objectContaining({
          serverId: "host",
          title: "Original question",
          topic: expect.objectContaining({
            topicKey: "msg:question",
            itemId: "answer",
            markRead: { seq: 2, timestampMs: 0, fallbackItemIds: ["answer"] },
          }),
        }),
      ]);
    } finally {
      queryClient.removeQueries({ queryKey: key });
    }
  });

  it("opens the exact unread specialist report without a main conclusion", () => {
    const main = agent({
      id: "report-main",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const scope = { workspaceId: "ws-1", mainAgentId: main.id };
    const key = workspaceTopicReadQueryKey("host", scope.workspaceId, scope.mainAgentId);
    const entriesKey = workspaceTopicEntriesQueryKey("host", scope.workspaceId, scope.mainAgentId);
    const timestampMs = 2000;
    const timestamp = new Date(timestampMs).toISOString();
    const sessions = {
      host: {
        ...session([
          main,
          agent({ id: "specialist", parentAgentId: main.id }),
          agent({
            id: "working-specialist",
            parentAgentId: main.id,
            labels: { "paseo.parent-reporting": "explicit" },
          }),
        ]),
        serverInfo: {
          features: { workspaceTopicReadState: true },
        } as SidebarAttentionSession["serverInfo"],
        agentStreamTail: new Map<string, StreamItem[]>([
          [
            "specialist",
            [
              {
                kind: "assistant_message",
                id: "local-item",
                messageId: "report-source",
                timestamp: new Date(2000),
                text: "Specialist finished",
              },
            ],
          ],
          [
            main.id,
            [
              {
                kind: "user_message",
                id: "prompt",
                messageId: "question",
                text: "Original question",
                timestamp: new Date(1000),
                timelineCursor: { epoch: "one", seq: 1 },
              },
            ],
          ],
        ]),
      },
    };
    try {
      queryClient.setQueryData(key, {
        ...scope,
        watermarkEpoch: "one",
        watermarkSeq: 1,
        watermarkTimestampMs: 0,
        topics: [],
        revision: 2,
      });
      queryClient.setQueryData(entriesKey, [
        {
          ...scope,
          topicKey: "msg:question",
          rootMessageId: "question",
          entryId: "report-entry",
          role: "agent_reply",
          origin: "subagent_report",
          reportStatus: "completed",
          authorAgentId: "specialist",
          routedAgentId: "specialist",
          sourceMessageId: JSON.stringify(["host", "specialist", "report-source"]),
          text: "Specialist finished",
          status: "completed",
          seq: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ]);
      expect(selectSidebarUnreadConclusions(sessions)).toEqual([
        expect.objectContaining({
          title: "Original question",
          timestampMs,
          topic: expect.objectContaining({
            topicKey: "msg:question",
            itemId: "thread:report-entry",
            preview: "Specialist finished",
            markRead: { seq: null, timestampMs, fallbackItemIds: ["thread:report-entry"] },
          }),
        }),
      ]);
      queryClient.setQueryData(key, {
        ...scope,
        watermarkEpoch: "one",
        watermarkSeq: 1,
        watermarkTimestampMs: timestampMs,
        topics: [],
        revision: 3,
      });
      expect(selectSidebarUnreadConclusions(sessions)).toEqual([]);
    } finally {
      queryClient.removeQueries({ queryKey: key });
      queryClient.removeQueries({ queryKey: entriesKey });
    }
  });

  it("collects finished root conversations from every host", () => {
    const sessions = {
      "host-a": session([agent({ id: "a1", title: "Fix login" })]),
      "host-b": session([agent({ id: "b1", title: "Add export" })]),
    };

    const items = selectSidebarUnreadConclusions(sessions);

    expect(items.map((item) => item.serverId).sort()).toEqual(["host-a", "host-b"]);
    expect(items.find((item) => item.serverId === "host-a")).toMatchObject({
      kind: "finished",
      agentId: "a1",
      workspaceId: "ws-1",
      workspaceKey: "host-a:ws-1",
      title: "Fix login",
      workspaceName: "Workspace ws-1",
      projectName: "Paseo",
    });
  });

  it("keeps only unread finished conversations", () => {
    const sessions = {
      host: session([
        agent({ id: "finished" }),
        agent({ id: "read", requiresAttention: false }),
        agent({ id: "error", attentionReason: "error" }),
        agent({ id: "permission", attentionReason: "permission" }),
        agent({ id: "no-reason", attentionReason: null }),
      ]),
    };

    expect(ids(sessions)).toEqual(["host/finished"]);
  });

  it("includes finished children in their parent's workspace and preserves workspace roots", () => {
    const sessions = {
      host: session([
        agent({ id: "root" }),
        agent({ id: "child", parentAgentId: "root" }),
        agent({ id: "orphan-child", parentAgentId: "missing" }),
        // A subagent moved to another workspace is that workspace's root.
        agent({ id: "moved", parentAgentId: "root", workspaceId: "ws-2" }),
      ]),
    };
    sessions.host.workspaces.set("ws-2", workspace({ id: "ws-2" }));

    expect(ids(sessions).sort()).toEqual(["host/child", "host/moved", "host/root"]);
  });

  it("skips same-workspace children with unfinished work", () => {
    const sessions = {
      host: session([
        agent({ id: "root", requiresAttention: false }),
        agent({ id: "ready", parentAgentId: "root" }),
        agent({ id: "running", parentAgentId: "root", status: "running" }),
        agent({
          id: "open-turn",
          parentAgentId: "root",
          turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
        }),
        agent({ id: "waiting", parentAgentId: "root", backgroundWork: { count: 1 } }),
        agent({ id: "dispatching", parentAgentId: "root" }),
        agent({ id: "grandchild", parentAgentId: "dispatching", status: "running" }),
      ]),
    };

    expect(ids(sessions)).toEqual(["host/ready"]);
  });

  it("excludes finished root notifications whose turn is not settled", () => {
    const active = agent({ id: "work", status: "running" });
    const open = agent({
      id: "open",
      turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
    });
    const waiting = agent({
      id: "waiting",
      pendingPermissions: [{ id: "approval" }] as Agent["pendingPermissions"],
    });
    expect(ids({ host: session([active, open, waiting, agent({ id: "settled" })]) })).toEqual([
      "host/settled",
    ]);
  });

  it("excludes background, archived, and missing, archiving, or background workspaces", () => {
    const sessions = {
      host: session(
        [
          agent({ id: "ok" }),
          agent({ id: "background", background: true }),
          agent({ id: "archived", archivedAt: new Date() }),
          agent({ id: "no-workspace", workspaceId: "ws-missing" }),
          agent({ id: "archiving", workspaceId: "ws-archiving" }),
          agent({ id: "bg-workspace", workspaceId: "ws-bg" }),
        ],
        [
          workspace({ id: "ws-1" }),
          workspace({ id: "ws-archiving", archivingAt: "2026-01-01T00:00:00Z" }),
          workspace({ id: "ws-bg", background: true }),
        ],
      ),
    };

    expect(ids(sessions)).toEqual(["host/ok"]);
  });

  describe("dispatch transitions", () => {
    it.each(["running", "initializing"] as const)(
      "skips a conversation with a %s subagent",
      (status) => {
        const sessions = {
          host: session([
            agent({ id: "root" }),
            agent({ id: "child", parentAgentId: "root", status, requiresAttention: false }),
            agent({ id: "other" }),
          ]),
        };

        expect(ids(sessions)).toEqual(["host/other"]);
      },
    );

    it("skips a conversation whose grandchild is still working", () => {
      const sessions = {
        host: session([
          agent({ id: "root" }),
          agent({ id: "child", parentAgentId: "root", requiresAttention: false }),
          agent({
            id: "grandchild",
            parentAgentId: "child",
            status: "running",
            requiresAttention: false,
          }),
        ]),
      };

      expect(ids(sessions)).toEqual([]);
    });

    it("ignores archived subagents and idle subagents", () => {
      const sessions = {
        host: session([
          agent({ id: "root" }),
          agent({
            id: "archived-child",
            parentAgentId: "root",
            status: "running",
            archivedAt: new Date(),
            requiresAttention: false,
          }),
          agent({ id: "idle-child", parentAgentId: "root", requiresAttention: false }),
        ]),
      };

      expect(ids(sessions)).toEqual(["host/root"]);
    });

    it("skips a conversation with running background work", () => {
      const sessions = {
        host: session([
          agent({ id: "busy", backgroundWork: { count: 2, runningCount: 1 } }),
          agent({ id: "busy-by-count", backgroundWork: { count: 1 } }),
          agent({ id: "settled", backgroundWork: { count: 3, runningCount: 0 } }),
          agent({ id: "none", backgroundWork: { count: 0 } }),
        ]),
      };

      expect(ids(sessions).sort()).toEqual(["host/none", "host/settled"]);
    });

    it("skips a conversation with unsummarized subagent reports", () => {
      const sessions = {
        host: session([
          agent({
            id: "pending",
            pendingSubagentInbox: { count: 1, items: [] },
          }),
          agent({
            id: "drained",
            pendingSubagentInbox: { count: 0, items: [] },
          }),
        ]),
      };

      expect(ids(sessions)).toEqual(["host/drained"]);
    });

    it.each(["running", "initializing"] as const)(
      "skips a parent whose remote %s subagent on another host is still active",
      (status) => {
        const sessions = {
          "host-parent": session([agent({ id: "root" })]),
          "host-remote": session(
            [
              agent({
                id: "remote-child",
                workspaceId: "ws-remote",
                parentAgentId: null,
                status,
                requiresAttention: false,
                labels: {
                  "paseo.parent-agent-id": "root",
                  "paseo.parent-server-id": "host-parent",
                },
              }),
            ],
            [workspace({ id: "ws-remote" })],
          ),
        };

        expect(ids(sessions)).toEqual([]);
      },
    );

    it("does not surface a finished remote subagent as its own root and allows parent once remote child settles", () => {
      const sessions = {
        "host-parent": session([agent({ id: "root" })]),
        "host-remote": session(
          [
            agent({
              id: "remote-child",
              workspaceId: "ws-remote",
              parentAgentId: null,
              status: "idle",
              requiresAttention: true,
              attentionReason: "finished",
              labels: {
                "paseo.parent-agent-id": "root",
                "paseo.parent-server-id": "host-parent",
              },
            }),
          ],
          [workspace({ id: "ws-remote" })],
        ),
      };

      expect(ids(sessions)).toEqual(["host-parent/root"]);
    });
  });

  describe("ordering and titles", () => {
    it("sorts newest first by attention time, falling back to updatedAt", () => {
      const sessions = {
        host: session([
          agent({ id: "old", attentionTimestamp: new Date("2026-01-01T00:00:01Z") }),
          agent({ id: "new", attentionTimestamp: new Date("2026-01-01T00:00:30Z") }),
          agent({
            id: "fallback",
            attentionTimestamp: null,
            updatedAt: new Date("2026-01-01T00:00:20Z"),
          }),
        ]),
      };

      expect(ids(sessions)).toEqual(["host/new", "host/fallback", "host/old"]);
    });

    it("breaks timestamp ties with a stable key", () => {
      const at = new Date("2026-01-01T00:00:10Z");
      const sessions = {
        "host-b": session([agent({ id: "x", attentionTimestamp: at })]),
        "host-a": session([
          agent({ id: "z", attentionTimestamp: at }),
          agent({ id: "y", attentionTimestamp: at }),
        ]),
      };

      expect(ids(sessions)).toEqual(["host-a/y", "host-a/z", "host-b/x"]);
    });

    it("falls back from the agent title to the workspace title, then name", () => {
      const sessions = {
        host: session(
          [
            agent({ id: "titled", title: "  Fix login  " }),
            agent({ id: "blank", title: "   ", workspaceId: "ws-titled" }),
            agent({ id: "null-title", workspaceId: "ws-named" }),
          ],
          [
            workspace({ id: "ws-1" }),
            workspace({ id: "ws-titled", title: "Release prep" }),
            workspace({ id: "ws-named", name: "feature-x", projectCustomName: "Custom" }),
          ],
        ),
      };

      const byId = new Map<string, SidebarAttentionItem>();
      for (const item of selectSidebarUnreadConclusions(sessions)) byId.set(item.agentId, item);

      expect(byId.get("titled")?.title).toBe("Fix login");
      expect(byId.get("blank")?.title).toBe("Release prep");
      expect(byId.get("null-title")).toMatchObject({
        title: "feature-x",
        workspaceName: "feature-x",
        projectName: "Custom",
      });
    });
  });

  it("compares item lists by content", () => {
    const sessions = { host: session([agent({ id: "a" })]) };
    const first = selectSidebarUnreadConclusions(sessions);
    const second = selectSidebarUnreadConclusions(sessions);

    expect(first).not.toBe(second);
    expect(areSidebarAttentionItemsEqual(first, second)).toBe(true);
    expect(
      areSidebarAttentionItemsEqual(first, [
        { ...first[0]!, timestampMs: first[0]!.timestampMs + 1 },
      ]),
    ).toBe(false);
  });

  it("excludes deferred workspaces, archived projects, closed children, and filter-hidden workspaces, and respects showBackground", () => {
    const snoozedWs = workspace({
      id: "ws-snoozed",
      projectId: "proj-active",
      snoozedUntil: "2026-12-31T00:00:00Z",
    });
    const parkedWs = workspace({
      id: "ws-parked",
      projectId: "proj-active",
      parkedAt: "2026-01-01T00:00:00Z",
    });
    const bgWs = workspace({ id: "ws-bg", projectId: "proj-active", background: true });
    const activeWs = workspace({ id: "ws-1", projectId: "proj-active" });
    const archivedProjWs = workspace({ id: "ws-archived-proj", projectId: "proj-archived" });

    const sessions: Record<string, SidebarAttentionSession> = {
      host: {
        ...session(
          [
            agent({ id: "ok", workspaceId: activeWs.id }),
            agent({
              id: "closed-child",
              parentAgentId: "ok",
              workspaceId: activeWs.id,
              status: "closed",
            }),
            agent({ id: "snoozed", workspaceId: snoozedWs.id }),
            agent({ id: "parked", workspaceId: parkedWs.id }),
            agent({ id: "bg", workspaceId: bgWs.id }),
            agent({ id: "archived-proj", workspaceId: archivedProjWs.id }),
          ],
          [activeWs, snoozedWs, parkedWs, bgWs, archivedProjWs],
        ),
        projects: new Map([
          [
            "proj-active",
            {
              projectId: "proj-active",
              projectDisplayName: "Paseo",
              projectCustomName: null,
              projectRootPath: "/repo",
              projectKind: "git",
            },
          ],
        ]),
        hasHydratedWorkspaces: true,
      },
    };

    expect(ids(sessions)).toEqual(["host/ok"]);
    expect(
      selectSidebarUnreadConclusions(sessions, { showBackground: true }).map(
        (item) => `${item.serverId}/${item.agentId}`,
      ),
    ).toEqual(["host/ok", "host/bg"]);
    expect(
      selectSidebarUnreadConclusions(sessions, {
        showBackground: true,
        visibleWorkspaceKeys: new Set(["host:ws-bg"]),
      }).map((item) => `${item.serverId}/${item.agentId}`),
    ).toEqual(["host/bg"]);
  });

  it("excludes navigationOnly and old-host bare finished entries from unread conclusions across cold start, read, manual unread, and cache eviction", () => {
    const main = agent({
      id: "topic-main-lifecycle",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const legacyTopicMain = agent({
      id: "legacy-topic-main",
      workspaceId: "ws-legacy-topic",
    });
    const stream: StreamItem[] = [
      {
        kind: "user_message",
        id: "prompt-1",
        messageId: "m-1",
        text: "Investigate badge",
        timestamp: new Date(1000),
        timelineCursor: { epoch: "ep-1", seq: 1 },
      },
      {
        kind: "assistant_message",
        id: "reply-1",
        text: "Root cause confirmed.",
        timestamp: new Date(2000),
        timelineCursor: { epoch: "ep-1", seq: 2 },
      },
    ];
    const sessions: Record<string, SidebarAttentionSession> = {
      host: {
        ...session([main]),
        serverInfo: {
          features: { workspaceTopicReadState: true },
        } as SidebarAttentionSession["serverInfo"],
        agentStreamTail: new Map([[main.id, stream]]),
      },
      "old-host": {
        ...session(
          [
            main,
            legacyTopicMain,
            agent({
              id: "explicit-child",
              parentAgentId: main.id,
              labels: { "paseo.parent-reporting": "explicit" },
            }),
          ],
          [
            workspace({ id: "ws-1" }),
            workspace({
              id: "ws-legacy-topic",
              topic: { mainAgentId: legacyTopicMain.id } as WorkspaceDescriptor["topic"],
            }),
          ],
        ),
        serverInfo: {
          features: { workspaceTopicReadState: false },
        } as SidebarAttentionSession["serverInfo"],
      },
    };
    const readKey = workspaceTopicReadQueryKey("host", "ws-1", main.id);
    queryClient.removeQueries({ queryKey: readKey, exact: true });
    try {
      // Cold start without readSnapshot and old-host bare finished main entries are both excluded.
      const coldStart = selectSidebarUnreadConclusions(sessions);
      expect(coldStart).toEqual([]);
      expect(isConfirmedUnreadConclusion({ navigationOnly: true })).toBe(false);

      // Loading readSnapshot before the reply makes it a confirmed readable unread conclusion.
      queryClient.setQueryData(readKey, {
        workspaceId: "ws-1",
        mainAgentId: main.id,
        watermarkEpoch: "ep-1",
        watermarkSeq: 1,
        watermarkTimestampMs: 1000,
        topics: [],
        revision: 1,
      });
      const unread = selectSidebarUnreadConclusions(sessions);
      expect(unread).toHaveLength(1);
      expect(unread.filter(isConfirmedUnreadConclusion)).toHaveLength(1);

      // Advancing watermark past the reply marks it read.
      queryClient.setQueryData(readKey, {
        workspaceId: "ws-1",
        mainAgentId: main.id,
        watermarkEpoch: "ep-1",
        watermarkSeq: 2,
        watermarkTimestampMs: 2000,
        topics: [],
        revision: 2,
      });
      expect(selectSidebarUnreadConclusions(sessions)).toEqual([]);

      // Manual mark-unread restores a confirmed unread conclusion.
      queryClient.setQueryData(readKey, {
        workspaceId: "ws-1",
        mainAgentId: main.id,
        watermarkEpoch: "ep-1",
        watermarkSeq: 2,
        watermarkTimestampMs: 2000,
        topics: [
          {
            topicKey: "msg:m-1",
            readUpToSeq: 1,
            readUpToTimestampMs: 1000,
            markedUnreadAtMs: 3000,
            updatedAt: "2026-01-01T00:00:03.000Z",
          },
        ],
        revision: 3,
      });
      expect(
        selectSidebarUnreadConclusions(sessions).filter(isConfirmedUnreadConclusion),
      ).toHaveLength(1);

      // Cache eviction removes readSnapshot and excludes the topic from unread conclusions and badges.
      queryClient.removeQueries({ queryKey: readKey, exact: true });
      expect(selectSidebarUnreadConclusions(sessions)).toEqual([]);
    } finally {
      queryClient.removeQueries({ queryKey: readKey, exact: true });
    }
  });
});

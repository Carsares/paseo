import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { WORKSPACE_MAIN_ROLE, WORKSPACE_ROLE_LABEL } from "@getpaseo/protocol/agent-labels";
import { clampSeenTopicWatermark } from "@/agent-stream/topic-card/use-topic-viewport-read";
import { queryClient } from "@/data/query-client";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import type { StreamItem } from "@/types/stream";
import { workspaceTopicReadQueryKey } from "@/topic-read/queries";
import { workspaceTopicEntriesQueryKey } from "@/topic-threads/queries";
import {
  areSidebarAttentionItemsEqual,
  canMarkSidebarAttentionRead,
  captureWorkspaceEntryReadSnapshot,
  clearWorkspaceEntryReadSnapshot,
  hasUnreadConclusionCoordinates,
  hydrateWorkspaceEntryReadSnapshot,
  isConfirmedUnreadConclusion,
  selectSidebarTopicReadObservationScopes,
  selectSidebarUnreadConclusions,
  sidebarAttentionKey,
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
        ...session(
          [main],
          [
            workspace({
              id: "ws-1",
              topic: { mainAgentId: main.id } as WorkspaceDescriptor["topic"],
            }),
          ],
        ),
        serverInfo: {
          features: { workspaceTopicReadState: true, teamConclusionAttention: true },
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
          features: { workspaceTopicReadState: true, teamConclusionAttention: true },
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
        ...session(
          [main],
          [
            workspace({
              id: "ws-1",
              topic: { mainAgentId: main.id } as WorkspaceDescriptor["topic"],
            }),
          ],
        ),
        serverInfo: {
          features: { workspaceTopicReadState: true, teamConclusionAttention: true },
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

  it("excludes conclusions without valid coordinates or from mismatched epochs", () => {
    const main = agent({
      id: "coord-main",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const localQueryClient = new QueryClient();
    const readKey = workspaceTopicReadQueryKey("host", "ws-1", main.id);
    localQueryClient.setQueryData(readKey, {
      workspaceId: "ws-1",
      mainAgentId: main.id,
      watermarkEpoch: "ep-current",
      watermarkSeq: 1,
      watermarkTimestampMs: 1000,
      topics: [],
      revision: 1,
    });
    const sessions: Record<string, SidebarAttentionSession> = {
      host: {
        ...session([
          main,
          agent({
            id: "zero-ts",
            attentionTimestamp: new Date(0),
            updatedAt: new Date(0),
          }),
        ]),
        serverInfo: {
          features: { workspaceTopicReadState: true, teamConclusionAttention: true },
        } as SidebarAttentionSession["serverInfo"],
        agentStreamTail: new Map<string, StreamItem[]>([
          [
            main.id,
            [
              {
                kind: "user_message",
                id: "p1",
                messageId: "m1",
                text: "Stale epoch question",
                timestamp: new Date(1000),
                timelineCursor: { epoch: "ep-stale", seq: 1 },
              },
              {
                kind: "assistant_message",
                id: "a1",
                text: "Mismatched epoch answer",
                timestamp: new Date(2000),
                timelineCursor: { epoch: "ep-stale", seq: 2 },
              },
              {
                kind: "user_message",
                id: "p2",
                messageId: "m2",
                text: "Coordinate-less question",
                timestamp: new Date(3000),
                timelineCursor: { epoch: "ep-current", seq: 1 },
              },
              {
                kind: "assistant_message",
                id: "a2",
                text: "No coordinates answer",
                timestamp: new Date(0),
              },
            ],
          ],
        ]),
      },
    };
    expect(selectSidebarUnreadConclusions(sessions, { queryClient: localQueryClient })).toEqual([]);
    expect(
      hasUnreadConclusionCoordinates({
        kind: "finished",
        serverId: "host",
        workspaceId: "ws-1",
        workspaceKey: "host:ws-1",
        agentId: "zero-ts",
        title: "Zero",
        workspaceName: "ws-1",
        projectName: null,
        timestampMs: 0,
      }),
    ).toBe(false);
  });
});

describe("workspace-entry snapshot-capped auto-read", () => {
  it("captures and clears pre-entry main-control topics and sibling finished subagents while preserving post-entry content and partial failures", async () => {
    const localQueryClient = new QueryClient();
    const main = agent({
      id: "main-1",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const sibling = agent({
      id: "sub-1",
      parentAgentId: main.id,
      attentionTimestamp: new Date(3000),
    });
    const postEntrySibling = agent({
      id: "sub-2",
      parentAgentId: main.id,
      attentionTimestamp: new Date(4000),
    });
    const errored = agent({
      id: "err-1",
      status: "error",
      attentionReason: "error",
      attentionTimestamp: new Date(3500),
    });
    const readKey = workspaceTopicReadQueryKey("host", "ws-1", main.id);
    const initialReadSnapshot = {
      workspaceId: "ws-1",
      mainAgentId: main.id,
      watermarkEpoch: "ep-1",
      watermarkSeq: 1,
      watermarkTimestampMs: 1000,
      topics: [],
      revision: 1,
    };
    localQueryClient.setQueryData(readKey, initialReadSnapshot);

    const sessions: Record<string, SidebarAttentionSession> = {
      host: {
        ...session(
          [main, sibling, postEntrySibling, errored],
          [
            workspace({
              id: "ws-1",
              topic: { mainAgentId: main.id } as WorkspaceDescriptor["topic"],
            }),
          ],
        ),
        serverInfo: {
          features: { workspaceTopicReadState: true, teamConclusionAttention: true },
        } as SidebarAttentionSession["serverInfo"],
        agentStreamTail: new Map<string, StreamItem[]>([
          [
            main.id,
            [
              {
                kind: "user_message",
                id: "p-a",
                messageId: "a",
                text: "Topic A",
                timestamp: new Date(1000),
                timelineCursor: { epoch: "ep-1", seq: 1 },
              },
              {
                kind: "assistant_message",
                id: "r-a",
                text: "Old conclusion A",
                timestamp: new Date(2000),
                timelineCursor: { epoch: "ep-1", seq: 2 },
              },
              {
                kind: "user_message",
                id: "p-b",
                messageId: "b",
                text: "Topic B",
                timestamp: new Date(2100),
                timelineCursor: { epoch: "ep-1", seq: 3 },
              },
              {
                kind: "assistant_message",
                id: "r-b",
                text: "Old conclusion B",
                timestamp: new Date(2500),
                timelineCursor: { epoch: "ep-1", seq: 4 },
              },
            ],
          ],
        ]),
      },
    };

    const snapshot = captureWorkspaceEntryReadSnapshot({
      serverId: "host",
      workspaceId: "ws-1",
      sessions,
      queryClient: localQueryClient,
    });
    expect(snapshot.workspaceHasTopic).toBe(true);
    expect(snapshot.topicTargets.map((t) => [t.topicKey, t.seq])).toEqual([
      ["msg:a", 2],
      ["msg:b", 4],
    ]);
    expect(snapshot.agentTargets.map((a) => a.agentId).sort()).toEqual(["sub-1", "sub-2"]);

    // Before clearing runs, postEntrySibling finishes a newer turn after entry!
    sessions.host!.agents = new Map([
      [main.id, main],
      [sibling.id, sibling],
      [postEntrySibling.id, { ...postEntrySibling, attentionTimestamp: new Date(9000) }],
      [errored.id, errored],
    ]);

    // Simulate partial failure: msg:a succeeds, msg:b fails with server error, sub-1 fails network.
    const markWorkspaceTopicRead = vi.fn(async (req: { topicKey: string; seq?: number }) => {
      if (req.topicKey === "msg:a") {
        return {
          requestId: "r1",
          snapshot: {
            ...initialReadSnapshot,
            topics: [
              {
                topicKey: "msg:a",
                readUpToSeq: req.seq ?? 2,
                readUpToTimestampMs: 0,
                markedUnreadAtMs: null,
                updatedAt: "2026-01-01T00:00:05.000Z",
              },
            ],
            revision: 2,
          },
          error: null,
        };
      }
      return { requestId: "r2", snapshot: null, error: "Temporary failure" };
    });
    const clearAgentAttention = vi.fn(async (id: string) => {
      if (id === "sub-1") throw new Error("Network blip");
    });

    const result = await clearWorkspaceEntryReadSnapshot({
      snapshot,
      queryClient: localQueryClient,
      getSessions: () => sessions,
      getOnlineClient: () => ({ markWorkspaceTopicRead, clearAgentAttention }),
    });

    expect(result.clearedKeys).toEqual([JSON.stringify(["topic", main.id, "msg:a"])]);
    expect(result.failedKeys.sort()).toEqual([
      JSON.stringify(["agent", "sub-1"]),
      JSON.stringify(["topic", main.id, "msg:b"]),
    ]);
    expect(result.skippedKeys).toEqual([JSON.stringify(["agent", "sub-2"])]);
    // postEntrySibling (newer attentionTimestamp) was NOT cleared; errored agent was never touched;
    // sub-1 used the guarded `{ workspaceId, attentionTimestamp }` contract.
    expect(clearAgentAttention).toHaveBeenCalledExactlyOnceWith("sub-1", {
      workspaceId: "ws-1",
      attentionTimestamp: new Date(3000).toISOString(),
    });
    // Only msg:a's confirmed snapshot was applied; msg:b remains unread in cache.
    const remaining = selectSidebarUnreadConclusions(sessions, { queryClient: localQueryClient });
    expect(remaining.some((item) => item.topic?.topicKey === "msg:a")).toBe(false);
    expect(remaining.some((item) => item.topic?.topicKey === "msg:b")).toBe(true);
    expect(remaining.some((item) => item.agentId === "sub-1")).toBe(true);
    expect(remaining.some((item) => item.agentId === "sub-2")).toBe(true);
  });

  it("handles legacy Main Control workspaces without workspace.topic using bounded clearAgentAttention instead of topic read RPCs", async () => {
    const localQueryClient = new QueryClient();
    const legacyMain = agent({
      id: "legacy-main",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
      attentionTimestamp: new Date("2026-01-01T00:00:10.000Z"),
    });
    const sessions: Record<string, SidebarAttentionSession> = {
      host: {
        ...session([legacyMain], [workspace({ id: "ws-1" })]), // No workspace.topic
        serverInfo: {
          features: { workspaceTopicReadState: true, teamConclusionAttention: true },
        } as SidebarAttentionSession["serverInfo"],
      },
    };

    // Legacy Main Control without `workspace.topic` must be visible in ordinary unread conclusions.
    expect(selectSidebarUnreadConclusions(sessions, { queryClient: localQueryClient })).toEqual([
      expect.objectContaining({
        serverId: "host",
        workspaceId: "ws-1",
        agentId: "legacy-main",
      }),
    ]);

    const snapshot = captureWorkspaceEntryReadSnapshot({
      serverId: "host",
      workspaceId: "ws-1",
      sessions,
      queryClient: localQueryClient,
    });
    expect(snapshot.workspaceHasTopic).toBe(false);
    expect(snapshot.topicTargets).toEqual([]);
    expect(snapshot.agentTargets).toEqual([
      {
        key: JSON.stringify(["agent", "legacy-main"]),
        agentId: "legacy-main",
        attentionTimestampMs: Date.parse("2026-01-01T00:00:10.000Z"),
        attentionTimestampIso: "2026-01-01T00:00:10.000Z",
        isMainControl: true,
      },
    ]);

    const markWorkspaceTopicRead = vi.fn();
    const clearAgentAttention = vi.fn(async () => {});
    const result = await clearWorkspaceEntryReadSnapshot({
      snapshot,
      queryClient: localQueryClient,
      getSessions: () => sessions,
      getOnlineClient: () => ({ markWorkspaceTopicRead, clearAgentAttention }),
    });

    expect(markWorkspaceTopicRead).not.toHaveBeenCalled();
    expect(clearAgentAttention).toHaveBeenCalledExactlyOnceWith("legacy-main", {
      workspaceId: "ws-1",
      attentionTimestamp: "2026-01-01T00:00:10.000Z",
    });
    expect(result.clearedKeys).toEqual([JSON.stringify(["agent", "legacy-main"])]);
  });

  it("clamps topic viewport auto-read strictly to the workspace-entry snapshot cap", () => {
    const cap = {
      active: true,
      ready: true,
      topicsByKey: new Map([
        [
          "msg:a",
          {
            epoch: "ep-1",
            seq: 2,
            timestampMs: 2000,
            fallbackItemIds: ["r-a-old"],
          },
        ],
      ]),
    };

    // Unready cap blocks viewport auto-read.
    expect(
      clampSeenTopicWatermark({
        topicKey: "msg:a",
        epoch: "ep-1",
        seenWatermark: { seq: 2, timestampMs: 2000, fallbackItemIds: ["r-a-old"] },
        cap: { ...cap, ready: false },
      }),
    ).toBeNull();

    // Post-entry new topic is blocked.
    expect(
      clampSeenTopicWatermark({
        topicKey: "msg:new-after-entry",
        epoch: "ep-1",
        seenWatermark: { seq: 5, timestampMs: 5000, fallbackItemIds: ["r-new"] },
        cap,
      }),
    ).toBeNull();

    // Post-entry new reply on existing topic is blocked when only post-entry reply is visible.
    expect(
      clampSeenTopicWatermark({
        topicKey: "msg:a",
        epoch: "ep-1",
        seenWatermark: { seq: 4, timestampMs: 4000, fallbackItemIds: ["r-a-new"] },
        cap,
      }),
    ).toBeNull();

    // Mixed pre-entry + post-entry visible replies clamp down to pre-entry upper bound.
    expect(
      clampSeenTopicWatermark({
        topicKey: "msg:a",
        epoch: "ep-1",
        seenWatermark: { seq: 4, timestampMs: 4000, fallbackItemIds: ["r-a-old", "r-a-new"] },
        cap,
      }),
    ).toEqual({ seq: 2, timestampMs: 2000, fallbackItemIds: ["r-a-old"] });

    // Once entry auto-read has settled (topicsByKey: null), explicitly seen conclusions pass through.
    expect(
      clampSeenTopicWatermark({
        topicKey: "msg:new-after-entry",
        epoch: "ep-1",
        seenWatermark: { seq: 5, timestampMs: 5000, fallbackItemIds: ["r-new"] },
        cap: { active: true, ready: true, topicsByKey: null },
      }),
    ).toEqual({ seq: 5, timestampMs: 5000, fallbackItemIds: ["r-new"] });
  });

  it("freezes the entry-instant upper bound across cold topic hydration so arrivals during loading stay unread", () => {
    const localQueryClient = new QueryClient();
    const main = agent({
      id: "cold-main",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const readKey = workspaceTopicReadQueryKey("host", "ws-1", main.id);
    const sessions: Record<string, SidebarAttentionSession> = {
      host: {
        ...session(
          [main],
          [
            workspace({
              id: "ws-1",
              topic: { mainAgentId: main.id } as WorkspaceDescriptor["topic"],
            }),
          ],
        ),
        serverInfo: {
          features: { workspaceTopicReadState: true, teamConclusionAttention: true },
        } as SidebarAttentionSession["serverInfo"],
        agentStreamTail: new Map<string, StreamItem[]>([
          [
            main.id,
            [
              {
                kind: "user_message",
                id: "p-a",
                messageId: "a",
                text: "Topic A",
                timestamp: new Date(1000),
                timelineCursor: { epoch: "ep-1", seq: 1 },
              },
              {
                kind: "assistant_message",
                id: "r-old",
                text: "Old conclusion",
                timestamp: new Date(2000),
                timelineCursor: { epoch: "ep-1", seq: 2 },
              },
            ],
          ],
        ]),
      },
    };

    // 1. Entry while topic read state is still cold: freezes seq <= 2 upper bound.
    const entrySnapshot = captureWorkspaceEntryReadSnapshot({
      serverId: "host",
      workspaceId: "ws-1",
      sessions,
      queryClient: localQueryClient,
    });
    expect(entrySnapshot.topicReadSnapshotLoaded).toBe(false);
    expect(entrySnapshot.entryUpperBound?.timelineKnown).toBe(true);
    expect(entrySnapshot.entryUpperBound?.timelineMaxSeqByEpoch.get("ep-1")).toBe(2);

    // 2. While waiting for read state, a NEW conclusion (seq 3) arrives in the SAME topic!
    sessions.host!.agentStreamTail = new Map<string, StreamItem[]>([
      [
        main.id,
        [
          ...(sessions.host!.agentStreamTail?.get(main.id) ?? []),
          {
            kind: "assistant_message",
            id: "r-new",
            text: "New conclusion during loading",
            timestamp: new Date(3000),
            timelineCursor: { epoch: "ep-1", seq: 3 },
          },
        ],
      ],
    ]);
    localQueryClient.setQueryData(readKey, {
      workspaceId: "ws-1",
      mainAgentId: main.id,
      watermarkEpoch: "ep-1",
      watermarkSeq: 1,
      watermarkTimestampMs: 1000,
      topics: [],
      revision: 1,
    });

    // 3. Hydrating only clears up to entry seq 2, leaving seq 3 unread.
    const hydrated = hydrateWorkspaceEntryReadSnapshot(entrySnapshot, {
      sessions,
      queryClient: localQueryClient,
    });
    expect(hydrated.topicReadSnapshotLoaded).toBe(true);
    expect(hydrated.topicTargets).toEqual([
      expect.objectContaining({ topicKey: "msg:a", epoch: "ep-1", seq: 2 }),
    ]);

    // 4. Cold timeline (unknown upper bound at entry) keeps newly fetched replies unread.
    const coldSessions: Record<string, SidebarAttentionSession> = {
      host: {
        ...sessions.host!,
        agentStreamTail: new Map(),
      },
    };
    const unknownEntry = captureWorkspaceEntryReadSnapshot({
      serverId: "host",
      workspaceId: "ws-1",
      sessions: coldSessions,
      queryClient: new QueryClient(),
      isAgentDataReady: false,
    });
    expect(unknownEntry.entryUpperBound?.timelineKnown).toBe(false);
    coldSessions.host!.agentStreamTail = sessions.host!.agentStreamTail;
    const unknownHydrated = hydrateWorkspaceEntryReadSnapshot(unknownEntry, {
      sessions: coldSessions,
      queryClient: localQueryClient,
    });
    expect(unknownHydrated.topicTargets).toEqual([]);
  });

  it("skips automatic entry agent clearing without unconditional fallback when teamConclusionAttention is unsupported or attentionTimestamp is missing", async () => {
    const localQueryClient = new QueryClient();
    const withRealTs = agent({
      id: "ordinary-1",
      attentionTimestamp: new Date("2026-01-01T00:00:10.000Z"),
    });
    const withoutRealTs = agent({
      id: "ordinary-no-iso",
      attentionTimestamp: undefined,
      updatedAt: new Date("2026-01-01T00:00:12.000Z"),
    });

    const oldHostSessions: Record<string, SidebarAttentionSession> = {
      "old-host": {
        ...session([withRealTs], [workspace({ id: "ws-1" })]),
        serverInfo: {
          features: { teamConclusionAttention: false },
        } as SidebarAttentionSession["serverInfo"],
      },
      "new-host": {
        ...session([withoutRealTs], [workspace({ id: "ws-1" })]),
        serverInfo: {
          features: { teamConclusionAttention: true },
        } as SidebarAttentionSession["serverInfo"],
      },
    };

    const clearAgentAttention = vi.fn(async () => {});
    const markWorkspaceTopicRead = vi.fn();

    const oldSnap = captureWorkspaceEntryReadSnapshot({
      serverId: "old-host",
      workspaceId: "ws-1",
      sessions: oldHostSessions,
      queryClient: localQueryClient,
    });
    const oldResult = await clearWorkspaceEntryReadSnapshot({
      snapshot: oldSnap,
      queryClient: localQueryClient,
      getSessions: () => oldHostSessions,
      getOnlineClient: () => ({ markWorkspaceTopicRead, clearAgentAttention }),
    });
    expect(clearAgentAttention).not.toHaveBeenCalled();
    expect(oldResult.clearedKeys).toEqual([]);
    expect(oldResult.skippedKeys).toEqual([JSON.stringify(["agent", "ordinary-1"])]);

    const noIsoSnap = captureWorkspaceEntryReadSnapshot({
      serverId: "new-host",
      workspaceId: "ws-1",
      sessions: oldHostSessions,
      queryClient: localQueryClient,
    });
    expect(noIsoSnap.agentTargets[0]?.attentionTimestampIso).toBeNull();
    const noIsoResult = await clearWorkspaceEntryReadSnapshot({
      snapshot: noIsoSnap,
      queryClient: localQueryClient,
      getSessions: () => oldHostSessions,
      getOnlineClient: () => ({ markWorkspaceTopicRead, clearAgentAttention }),
    });
    expect(clearAgentAttention).not.toHaveBeenCalled();
    expect(noIsoResult.clearedKeys).toEqual([]);
    expect(noIsoResult.skippedKeys).toEqual([JSON.stringify(["agent", "ordinary-no-iso"])]);
  });
});

describe("authoritative workspaceTopicReadEntries unread model", () => {
  it("uses summary.unreadEntryIds exclusively in cold history, excludes raw subagents and timeline fallbacks, and preserves non-Main-Control ordinary rules", () => {
    const localQueryClient = new QueryClient();
    const main = agent({
      id: "main-authoritative",
      workspaceId: "ws-main",
      status: "idle",
      requiresAttention: false,
      attentionReason: null,
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const rawChild = agent({
      id: "sub-finished",
      workspaceId: "ws-main",
      parentAgentId: main.id,
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
    });
    const coldEmptyMain = agent({
      id: "main-empty",
      workspaceId: "ws-main-empty",
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const ordinaryIdle = agent({
      id: "ordinary-done",
      workspaceId: "ws-ordinary",
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
    });
    const ordinaryUnfinished = agent({
      id: "ordinary-open",
      workspaceId: "ws-ordinary-open",
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      turn: { phase: "open", turnId: "t1", startedAt: null, cancellationRequestId: null },
    });

    const sessions: Record<string, SidebarAttentionSession> = {
      modern: {
        ...session(
          [main, rawChild, coldEmptyMain, ordinaryIdle, ordinaryUnfinished],
          [
            workspace({
              id: "ws-main",
              topic: { mainAgentId: main.id } as WorkspaceDescriptor["topic"],
            }),
            workspace({
              id: "ws-cold-unhydrated",
              topic: { mainAgentId: "main-cold-only" } as WorkspaceDescriptor["topic"],
            }),
            workspace({
              id: "ws-main-empty",
              topic: { mainAgentId: coldEmptyMain.id } as WorkspaceDescriptor["topic"],
            }),
            workspace({ id: "ws-ordinary" }),
            workspace({ id: "ws-ordinary-open" }),
          ],
        ),
        serverInfo: {
          features: {
            workspaceTopicReadState: true,
            workspaceTopicReadEntries: true,
            teamConclusionAttention: true,
          },
        } as SidebarAttentionSession["serverInfo"],
        // Even with local stream messages present on ws-main-empty, summary.unreadEntryIds is the
        // sole truth source and must NOT fall back to timeline/history heuristics.
        agentStreamTail: new Map<string, StreamItem[]>([
          [
            coldEmptyMain.id,
            [
              {
                kind: "user_message",
                id: "p1",
                messageId: "q1",
                text: "Question",
                timestamp: new Date(1000),
                timelineCursor: { epoch: "ep-empty", seq: 1 },
              },
              {
                kind: "assistant_message",
                id: "a1",
                text: "Ordinary progress update",
                timestamp: new Date(2000),
                timelineCursor: { epoch: "ep-empty", seq: 2 },
              },
            ],
          ],
        ]),
      },
    };

    // Cold observation scopes include every eligible Main Control workspace (even when mainAgent is not live in session.agents).
    expect(selectSidebarTopicReadObservationScopes(sessions)).toEqual([
      { serverId: "modern", workspaceId: "ws-cold-unhydrated", mainAgentId: "main-cold-only" },
      { serverId: "modern", workspaceId: "ws-main", mainAgentId: "main-authoritative" },
      { serverId: "modern", workspaceId: "ws-main-empty", mainAgentId: "main-empty" },
    ]);

    // Before snapshots arrive: only ordinary non-Main-Control finished workspace appears; no fallback green dot on Main Control workspaces or their subagents!
    const beforeSnapshots = selectSidebarUnreadConclusions(sessions, {
      queryClient: localQueryClient,
    });
    expect(beforeSnapshots.map((item) => `${item.workspaceId}:${item.agentId}`)).toEqual([
      "ws-ordinary:ordinary-done",
    ]);

    // Seed authoritative snapshots for ws-main (2 unread entries in same topic), ws-cold-unhydrated (1 unread entry with cold/absent mainAgent), and ws-main-empty (0 unread).
    localQueryClient.setQueryData(workspaceTopicReadQueryKey("modern", "ws-main", main.id), {
      workspaceId: "ws-main",
      mainAgentId: main.id,
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 4,
      summary: {
        epoch: "ep-main",
        entries: [
          {
            entryId: "main-output:message:e1",
            kind: "finding",
            preview: "Finding: Root cause fixed",
            timestampMs: 5_000,
            topicKey: "msg:shared",
            messageId: "e1",
            seq: 2,
          },
          {
            entryId: "main-output:message:e2",
            kind: "confirmation",
            preview: "Confirmation: Ready to ship?",
            timestampMs: 6_000,
            topicKey: "msg:shared",
            messageId: "e2",
            seq: 4,
          },
        ],
        unreadEntryIds: ["main-output:message:e1", "main-output:message:e2"],
      },
    });
    localQueryClient.setQueryData(
      workspaceTopicReadQueryKey("modern", "ws-cold-unhydrated", "main-cold-only"),
      {
        workspaceId: "ws-cold-unhydrated",
        mainAgentId: "main-cold-only",
        watermarkEpoch: null,
        watermarkSeq: -1,
        watermarkTimestampMs: 0,
        topics: [],
        revision: 2,
        summary: {
          epoch: null,
          entries: [
            {
              entryId: "main-output:turn:t-cold",
              kind: "proposal",
              preview: "Proposal: Cold persisted plan",
              timestampMs: 4_000,
            },
          ],
          unreadEntryIds: ["main-output:turn:t-cold"],
        },
      },
    );
    localQueryClient.setQueryData(
      workspaceTopicReadQueryKey("modern", "ws-main-empty", coldEmptyMain.id),
      {
        workspaceId: "ws-main-empty",
        mainAgentId: coldEmptyMain.id,
        watermarkEpoch: "ep-empty",
        watermarkSeq: 1,
        watermarkTimestampMs: 1000,
        topics: [],
        revision: 1,
        summary: {
          epoch: "ep-empty",
          entries: [],
          unreadEntryIds: [],
        },
      },
    );

    const loaded = selectSidebarUnreadConclusions(sessions, { queryClient: localQueryClient });
    expect(
      loaded.map((item) => ({
        workspaceId: item.workspaceId,
        agentId: item.agentId,
        entryId: item.topic?.entryId ?? null,
        entryKind: item.topic?.entryKind ?? null,
      })),
    ).toEqual([
      {
        workspaceId: "ws-ordinary",
        agentId: "ordinary-done",
        entryId: null,
        entryKind: null,
      },
      {
        workspaceId: "ws-main",
        agentId: main.id,
        entryId: "main-output:message:e2",
        entryKind: "confirmation",
      },
      {
        workspaceId: "ws-main",
        agentId: main.id,
        entryId: "main-output:message:e1",
        entryKind: "finding",
      },
      {
        workspaceId: "ws-cold-unhydrated",
        agentId: "main-cold-only",
        entryId: "main-output:turn:t-cold",
        entryKind: "proposal",
      },
    ]);

    // Every entry-backed item has distinct attention keys, valid coordinates, and is markable.
    const keys = new Set(loaded.map((item) => sidebarAttentionKey(item)));
    expect(keys.size).toBe(4);
    expect(loaded.every(hasUnreadConclusionCoordinates)).toBe(true);
    expect(loaded.every(canMarkSidebarAttentionRead)).toBe(true);
  });

  it("never auto-clears Main Control entries on workspace focus when workspaceTopicReadEntries is enabled while preserving ordinary workspace focus clearing", async () => {
    const localQueryClient = new QueryClient();
    const main = agent({
      id: "main-focus",
      workspaceId: "ws-main",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const child = agent({
      id: "child-focus",
      workspaceId: "ws-main",
      parentAgentId: main.id,
      attentionTimestamp: new Date("2026-01-01T00:00:10.000Z"),
    });
    const ordinary = agent({
      id: "ordinary-focus",
      workspaceId: "ws-ordinary",
      attentionTimestamp: new Date("2026-01-01T00:00:10.000Z"),
    });
    const sessions: Record<string, SidebarAttentionSession> = {
      modern: {
        ...session(
          [main, child, ordinary],
          [
            workspace({
              id: "ws-main",
              topic: { mainAgentId: main.id } as WorkspaceDescriptor["topic"],
            }),
            workspace({ id: "ws-ordinary" }),
          ],
        ),
        serverInfo: {
          features: {
            workspaceTopicReadState: true,
            workspaceTopicReadEntries: true,
            teamConclusionAttention: true,
          },
        } as SidebarAttentionSession["serverInfo"],
      },
    };
    localQueryClient.setQueryData(workspaceTopicReadQueryKey("modern", "ws-main", main.id), {
      workspaceId: "ws-main",
      mainAgentId: main.id,
      watermarkEpoch: null,
      watermarkSeq: -1,
      watermarkTimestampMs: 0,
      topics: [],
      revision: 2,
      summary: {
        epoch: "ep-1",
        entries: [
          {
            entryId: "main-output:message:e1",
            kind: "finding",
            preview: "Finding: Keep unread on focus",
            timestampMs: 2_000,
            topicKey: "msg:q1",
          },
        ],
        unreadEntryIds: ["main-output:message:e1"],
      },
    });

    const mainEntry = captureWorkspaceEntryReadSnapshot({
      serverId: "modern",
      workspaceId: "ws-main",
      sessions,
      queryClient: localQueryClient,
    });
    expect(mainEntry.workspaceHasTopic).toBe(true);
    expect(mainEntry.topicReadSnapshotLoaded).toBe(true);
    expect(mainEntry.topicTargets).toEqual([]);
    expect(mainEntry.agentTargets).toEqual([]);

    const hydratedMain = hydrateWorkspaceEntryReadSnapshot(mainEntry, {
      sessions,
      queryClient: localQueryClient,
    });
    expect(hydratedMain.topicTargets).toEqual([]);

    const markWorkspaceTopicRead = vi.fn();
    const clearAgentAttention = vi.fn(async () => {});
    const mainClear = await clearWorkspaceEntryReadSnapshot({
      snapshot: mainEntry,
      queryClient: localQueryClient,
      getSessions: () => sessions,
      getOnlineClient: () => ({ markWorkspaceTopicRead, clearAgentAttention }),
    });
    expect(markWorkspaceTopicRead).not.toHaveBeenCalled();
    expect(clearAgentAttention).not.toHaveBeenCalled();
    expect(mainClear).toEqual({ clearedKeys: [], failedKeys: [], skippedKeys: [] });

    // Non-Main-Control workspace still captures and clears via guarded clearAgentAttention.
    const ordinaryEntry = captureWorkspaceEntryReadSnapshot({
      serverId: "modern",
      workspaceId: "ws-ordinary",
      sessions,
      queryClient: localQueryClient,
    });
    expect(ordinaryEntry.agentTargets.map((target) => target.agentId)).toEqual(["ordinary-focus"]);
    await clearWorkspaceEntryReadSnapshot({
      snapshot: ordinaryEntry,
      queryClient: localQueryClient,
      getSessions: () => sessions,
      getOnlineClient: () => ({ markWorkspaceTopicRead, clearAgentAttention }),
    });
    expect(clearAgentAttention).toHaveBeenCalledExactlyOnceWith("ordinary-focus", {
      workspaceId: "ws-ordinary",
      attentionTimestamp: "2026-01-01T00:00:10.000Z",
    });
  });

  it("keeps authoritative Main Control unread entries surfaced while running or waiting on permission, while ordinary workspaces keep idle+finished+settled semantics", () => {
    const localQueryClient = new QueryClient();
    const runningMain = agent({
      id: "main-running",
      workspaceId: "ws-main-running",
      status: "running",
      requiresAttention: false,
      attentionReason: null,
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const runningChild = agent({
      id: "sub-running",
      workspaceId: "ws-main-running",
      parentAgentId: runningMain.id,
      status: "running",
      requiresAttention: false,
      attentionReason: null,
    });
    const permissionMain = agent({
      id: "main-perm",
      workspaceId: "ws-main-perm",
      status: "idle",
      pendingPermissions: [{ id: "perm-1" }] as Agent["pendingPermissions"],
      requiresAttention: true,
      attentionReason: "permission",
      labels: { [WORKSPACE_ROLE_LABEL]: WORKSPACE_MAIN_ROLE },
    });
    const ordinaryRunning = agent({
      id: "ord-running",
      workspaceId: "ws-ord-running",
      status: "running",
      requiresAttention: true,
      attentionReason: "finished",
    });
    const ordinaryPermission = agent({
      id: "ord-perm",
      workspaceId: "ws-ord-perm",
      status: "idle",
      pendingPermissions: [{ id: "perm-2" }] as Agent["pendingPermissions"],
      requiresAttention: true,
      attentionReason: "finished",
    });

    const sessions: Record<string, SidebarAttentionSession> = {
      modern: {
        ...session(
          [runningMain, runningChild, permissionMain, ordinaryRunning, ordinaryPermission],
          [
            workspace({
              id: "ws-main-running",
              topic: { mainAgentId: runningMain.id } as WorkspaceDescriptor["topic"],
            }),
            workspace({
              id: "ws-main-perm",
              topic: { mainAgentId: permissionMain.id } as WorkspaceDescriptor["topic"],
            }),
            workspace({ id: "ws-ord-running" }),
            workspace({ id: "ws-ord-perm" }),
          ],
        ),
        serverInfo: {
          features: {
            workspaceTopicReadState: true,
            workspaceTopicReadEntries: true,
            teamConclusionAttention: true,
          },
        } as SidebarAttentionSession["serverInfo"],
      },
    };

    localQueryClient.setQueryData(
      workspaceTopicReadQueryKey("modern", "ws-main-running", runningMain.id),
      {
        workspaceId: "ws-main-running",
        mainAgentId: runningMain.id,
        watermarkEpoch: null,
        watermarkSeq: -1,
        watermarkTimestampMs: 0,
        topics: [],
        revision: 3,
        summary: {
          epoch: "ep-run",
          entries: [
            {
              entryId: "main-output:message:done-before-next-turn",
              kind: "finding",
              preview: "Finding: Earlier formal conclusion",
              timestampMs: 3_000,
              topicKey: "msg:earlier",
            },
          ],
          unreadEntryIds: ["main-output:message:done-before-next-turn"],
        },
      },
    );
    localQueryClient.setQueryData(
      workspaceTopicReadQueryKey("modern", "ws-main-perm", permissionMain.id),
      {
        workspaceId: "ws-main-perm",
        mainAgentId: permissionMain.id,
        watermarkEpoch: null,
        watermarkSeq: -1,
        watermarkTimestampMs: 0,
        topics: [],
        revision: 2,
        summary: {
          epoch: "ep-perm",
          entries: [
            {
              entryId: "main-output:message:done-before-perm",
              kind: "proposal",
              preview: "Proposal: Ready while another turn waits for approval",
              timestampMs: 4_000,
              topicKey: "msg:earlier-perm",
            },
          ],
          unreadEntryIds: ["main-output:message:done-before-perm"],
        },
      },
    );

    const items = selectSidebarUnreadConclusions(sessions, { queryClient: localQueryClient });
    expect(items.map((item) => [item.workspaceId, item.topic?.entryId])).toEqual([
      ["ws-main-perm", "main-output:message:done-before-perm"],
      ["ws-main-running", "main-output:message:done-before-next-turn"],
    ]);
  });
});

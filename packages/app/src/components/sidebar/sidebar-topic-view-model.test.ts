import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { resolveActiveTopicCompletedAt } from "@/stores/sidebar-topic-completion-store";
import type { WorkspaceBlocker } from "@/workspace-blockers/model";
import {
  buildTopicGroups,
  buildWorkspaceTopicFacts,
  deriveTopicStatusClassification,
  resolveWorkspaceActionBucket,
  shouldShowInSidebarTopicMode,
  type TopicWorkspaceFacts,
} from "./sidebar-topic-view-model";

const t = ((key: string) => key) as unknown as TFunction;
const permissionBlocker: WorkspaceBlocker = {
  id: "permission",
  kind: "permission",
  title: "Approve bash",
  source: "Main Control",
  timestamp: null,
  summary: null,
  target: { kind: "permission", agentId: "main", requestId: "perm-1" },
};
const authorizationBlocker: WorkspaceBlocker = {
  id: "authorization",
  kind: "authorization",
  title: "Authorize export",
  source: "Main Control",
  timestamp: null,
  summary: null,
  target: { kind: "authorization", agentId: "main", requestId: "approve" },
};

function makeEntry(
  id: string,
  overrides: Partial<SidebarWorkspaceEntry> = {},
): SidebarWorkspaceEntry {
  return {
    workspaceKey: `srv:${id}`,
    workspaceId: id,
    serverId: "srv",
    projectViewKey: "srv:proj-1",
    projectName: "Paseo",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    workspaceDirectoryLabel: "/repo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    title: id,
    pinnedAt: null,
    labels: [],
    currentBranch: "main",
    statusBucket: "done",
    statusEnteredAt: new Date("2026-11-25T08:00:00.000Z"),
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    ...overrides,
  };
}

function makeFacts(overrides: Partial<TopicWorkspaceFacts> = {}): TopicWorkspaceFacts {
  return {
    isTopic: true,
    setupStatus: null,
    createdAt: new Date("2026-11-25T07:00:00.000Z"),
    lastUserMessageAt: new Date("2026-11-25T07:30:00.000Z"),
    completedAt: null,
    pendingDurableCount: 0,
    hasActiveWorkspaceAgent: false,
    ...overrides,
  };
}

describe("sidebar-topic-view-model", () => {
  it("falls back from an unbacked needs_input to the remaining workspace state", () => {
    const raw = makeEntry("legacy", { statusBucket: "needs_input", blockers: [] });
    expect(resolveWorkspaceActionBucket(raw, undefined)).toBe("done");
    expect(resolveWorkspaceActionBucket(raw, makeFacts({ hasActiveWorkspaceAgent: true }))).toBe(
      "running",
    );
    expect(resolveWorkspaceActionBucket(raw, makeFacts({ hasUnreadWorkspaceAgent: true }))).toBe(
      "attention",
    );
    expect(resolveWorkspaceActionBucket(raw, makeFacts({ hasFailedTask: true }))).toBe("failed");
    expect(
      deriveTopicStatusClassification(raw, makeFacts({ pendingDurableCount: 2 })),
    ).toMatchObject({ bucket: "in_progress", pendingReason: null });
  });

  it("reserves pending action for provider permissions, failures, and topics awaiting their first prompt (not authorization-only)", () => {
    expect(
      deriveTopicStatusClassification(
        makeEntry("perm", { statusBucket: "running", blockers: [permissionBlocker] }),
        makeFacts({ pendingDurableCount: 0 }),
      ),
    ).toMatchObject({ bucket: "pending_action", pendingReason: "approval" });

    expect(
      deriveTopicStatusClassification(
        makeEntry("auth-only", { statusBucket: "done", blockers: [authorizationBlocker] }),
        makeFacts({ pendingDurableCount: 2 }),
      ),
    ).toMatchObject({ bucket: "in_progress", pendingReason: null });

    expect(
      deriveTopicStatusClassification(
        makeEntry("setup-blocked", { statusBucket: "done" }),
        makeFacts({ setupStatus: "blocked" }),
      ),
    ).toMatchObject({ bucket: "pending_action", pendingReason: "failed" });

    expect(
      deriveTopicStatusClassification(
        makeEntry("unread", { statusBucket: "attention" }),
        makeFacts(),
      ),
    ).toMatchObject({ bucket: "in_progress", pendingReason: null });

    expect(
      deriveTopicStatusClassification(
        makeEntry("read-failure", { statusBucket: "done" }),
        makeFacts({ hasUnresolvedFailure: true, completedAt: new Date() }),
      ),
    ).toMatchObject({ bucket: "pending_action", pendingReason: "failed" });

    expect(
      deriveTopicStatusClassification(
        makeEntry("read-blocker", { statusBucket: "done", blockers: [permissionBlocker] }),
        makeFacts({ completedAt: new Date() }),
      ),
    ).toMatchObject({ bucket: "pending_action", pendingReason: "approval" });

    expect(
      deriveTopicStatusClassification(
        makeEntry("quiet", { statusBucket: "done" }),
        makeFacts({ lastUserMessageAt: null }),
      ),
    ).toMatchObject({ bucket: "pending_action", pendingReason: "awaiting_first_prompt" });
  });

  it("keeps a permission-blocked legacy workspace visible in topic mode while authorization-only stays out of needs_input", () => {
    const blocked = makeEntry("legacy", { blockers: [permissionBlocker] });
    const authOnly = makeEntry("legacy-auth", { blockers: [authorizationBlocker] });
    const facts = makeFacts({ isTopic: false, pendingDurableCount: 1 });
    expect(shouldShowInSidebarTopicMode(blocked, facts)).toBe(true);
    expect(resolveWorkspaceActionBucket(blocked, facts)).toBe("needs_input");
    expect(shouldShowInSidebarTopicMode(authOnly, facts)).toBe(false);
    expect(resolveWorkspaceActionBucket(authOnly, facts)).toBe("done");
    expect(shouldShowInSidebarTopicMode({ blockers: [] }, facts)).toBe(false);
  });

  it("keeps started idle topics in in_progress until explicitly marked completed, and reactivates on newer prompt", () => {
    const entry = makeEntry("active-topic", { statusBucket: "done" });
    expect(deriveTopicStatusClassification(entry, makeFacts())).toMatchObject({
      bucket: "in_progress",
      isActivelyWorking: false,
    });

    const completedFacts = buildWorkspaceTopicFacts({
      workspace: {
        id: "active-topic",
        topic: { summary: "Design", hideFromModel: false, revision: 1 },
        createdAt: new Date("2026-11-25T07:00:00.000Z"),
        lastUserMessageAt: new Date("2026-11-25T07:30:00.000Z"),
      } as never,
      workspaceAgents: [],
      completedAtIso: "2026-11-25T08:00:00.000Z",
      pendingDurableCount: 0,
    });
    expect(deriveTopicStatusClassification(entry, completedFacts).bucket).toBe("completed");

    // Only work/approval signals strictly newer than completedAtIso clear active completion
    expect(
      resolveActiveTopicCompletedAt({
        completedAtIso: "2026-11-25T08:00:00.000Z",
        latestReactivationAtMs: Date.parse("2026-11-25T08:05:00.000Z"),
      }),
    ).toBeNull();
    expect(
      resolveActiveTopicCompletedAt({
        completedAtIso: "2026-11-25T08:00:00.000Z",
        latestReactivationAtMs: Date.parse("2026-11-25T07:59:00.000Z"),
      }),
    ).toEqual(new Date("2026-11-25T08:00:00.000Z"));

    // Clearing an old unread conclusion (status === "done", statusEnteredAt > completedAt) must NOT reopen
    const doneAfterAttentionClear = buildWorkspaceTopicFacts({
      workspace: {
        id: "active-topic",
        status: "done",
        statusEnteredAt: new Date("2026-11-25T08:10:00.000Z"),
        topic: { summary: "Design", hideFromModel: false, revision: 1 },
        createdAt: new Date("2026-11-25T07:00:00.000Z"),
        lastUserMessageAt: new Date("2026-11-25T07:30:00.000Z"),
      } as never,
      workspaceAgents: [],
      completedAtIso: "2026-11-25T08:00:00.000Z",
      pendingDurableCount: 0,
    });
    expect(doneAfterAttentionClear.completedAt).toEqual(new Date("2026-11-25T08:00:00.000Z"));

    // Marking a topic with an older unread conclusion completed immediately moves it to completed
    const attentionEntry = makeEntry("unread-topic", {
      statusBucket: "attention",
      statusEnteredAt: new Date("2026-11-25T07:50:00.000Z"),
    });
    const completedOverOldAttention = buildWorkspaceTopicFacts({
      workspace: {
        id: "unread-topic",
        status: "attention",
        statusEnteredAt: new Date("2026-11-25T07:50:00.000Z"),
        topic: { summary: "Design", hideFromModel: false, revision: 1 },
        createdAt: new Date("2026-11-25T07:00:00.000Z"),
        lastUserMessageAt: new Date("2026-11-25T07:30:00.000Z"),
      } as never,
      workspaceAgents: [],
      completedAtIso: "2026-11-25T08:00:00.000Z",
      pendingDurableCount: 0,
    });
    expect(deriveTopicStatusClassification(attentionEntry, completedOverOldAttention).bucket).toBe(
      "completed",
    );

    // Persisted lastWorkAtIso recorded while host was filtered out invalidates older completedAtIso
    const reopenedByRecordedWork = buildWorkspaceTopicFacts({
      workspace: {
        id: "unread-topic",
        status: "done",
        statusEnteredAt: new Date("2026-11-25T08:12:00.000Z"),
        topic: { summary: "Design", hideFromModel: false, revision: 1 },
        createdAt: new Date("2026-11-25T07:00:00.000Z"),
        lastUserMessageAt: new Date("2026-11-25T07:30:00.000Z"),
      } as never,
      workspaceAgents: [],
      completedAtIso: "2026-11-25T08:00:00.000Z",
      lastWorkAtIso: "2026-11-25T08:10:00.000Z",
      pendingDurableCount: 0,
    });
    expect(reopenedByRecordedWork.completedAt).toBeNull();
  });

  it("orders topic groups as pending_action -> in_progress -> completed and ranks urgency within groups", () => {
    const doneTopic = makeEntry("t-completed");
    const idleInProgress = makeEntry("t-idle-progress");
    const runningTopic = makeEntry("t-running", { statusBucket: "running" });
    const quietNew = makeEntry("t-quiet");
    const unreadConclusion = makeEntry("t-unread", { statusBucket: "attention" });
    const needsApproval = makeEntry("t-approval", {
      statusBucket: "needs_input",
      blockers: [permissionBlocker],
    });

    const facts = new Map<string, TopicWorkspaceFacts>([
      [doneTopic.workspaceKey, makeFacts({ completedAt: new Date("2026-11-25T09:00:00.000Z") })],
      [
        idleInProgress.workspaceKey,
        makeFacts({ lastUserMessageAt: new Date("2026-11-25T09:10:00.000Z") }),
      ],
      [
        runningTopic.workspaceKey,
        makeFacts({ lastUserMessageAt: new Date("2026-11-25T08:10:00.000Z") }),
      ],
      [quietNew.workspaceKey, makeFacts({ lastUserMessageAt: null })],
      [unreadConclusion.workspaceKey, makeFacts()],
      [needsApproval.workspaceKey, makeFacts()],
    ]);

    const groups = buildTopicGroups({
      workspaces: [
        doneTopic,
        idleInProgress,
        quietNew,
        runningTopic,
        unreadConclusion,
        needsApproval,
      ],
      factsByWorkspaceKey: facts,
      projectNamesByViewKey: new Map([["srv:proj-1", "Paseo"]]),
      workspaceSort: "lastPrompt",
      t,
    });

    expect(groups.map((group) => group.bucket)).toEqual([
      "pending_action",
      "in_progress",
      "completed",
    ]);
    expect(groups[0]?.rows.map((row) => row.workspaceId)).toEqual(["t-approval", "t-quiet"]);
    expect(groups[1]?.rows.map((row) => row.workspaceId)).toEqual([
      "t-running",
      "t-idle-progress",
      "t-unread",
    ]);
    expect(groups[2]?.rows.map((row) => row.workspaceId)).toEqual(["t-completed"]);
  });

  it("ignores leftover unread, working, and permission flags on closed child agents", () => {
    const facts = buildWorkspaceTopicFacts({
      workspace: {
        id: "topic-ws",
        status: "done",
        topic: { summary: "Design", hideFromModel: false, revision: 1 },
        createdAt: new Date("2026-11-25T07:00:00.000Z"),
        lastUserMessageAt: new Date("2026-11-25T07:30:00.000Z"),
      } as never,
      workspaceAgents: [
        {
          archivedAt: null,
          background: false,
          status: "closed",
          turn: { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null },
          backgroundWork: { count: 1, runningCount: 1 },
          pendingSubagentInbox: { count: 1, items: [] },
          pendingPermissions: [{ id: "stale-perm" }] as never,
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: new Date("2026-11-25T09:00:00.000Z"),
          updatedAt: new Date("2026-11-25T09:00:00.000Z"),
        },
      ],
      completedAtIso: "2026-11-25T08:00:00.000Z",
      pendingDurableCount: 0,
    });

    expect(facts.hasActiveWorkspaceAgent).toBe(false);
    expect(facts.hasUnreadWorkspaceAgent).toBe(false);
    expect(facts.hasUnresolvedFailure).toBe(false);
    expect(facts.completedAt).toEqual(new Date("2026-11-25T08:00:00.000Z"));
  });
});

import { describe, expect, it, vi } from "vitest";
import type { CheckoutGitWorkingTree } from "@getpaseo/protocol/messages";
import { readLegacyCommitHead } from "./target";
import {
  isCommitRecoveryFailure,
  makeRecoveryDraft,
  matchesRecoveryScope,
  recoveryConflictKey,
  stagingRecoveryKey,
} from "./draft";

const scope = {
  serverId: "host",
  workspaceId: "workspace",
  cwd: "/tmp/worktree",
  repoRoot: "/tmp/worktree",
  branch: "feature",
};

describe("Git recovery drafts", () => {
  it("keeps the recent tail of a long check log for the shared preview", () => {
    const draft = makeRecoveryDraft({
      scope,
      kind: "check",
      subject: "PR #14 · tests",
      evidence: `old output ${"x".repeat(8000)}\nrecent failure`,
      missingLogs: false,
    });
    expect(draft.evidence).toHaveLength(6000);
    expect(draft.evidence).toMatch(/recent failure$/);
    expect(draft.evidence).not.toContain("old output");
    expect(draft.truncated).toBe(true);
  });

  it("carries a missing log state even when check metadata is available", () => {
    const draft = makeRecoveryDraft({
      scope,
      kind: "check",
      subject: "PR #14 · tests",
      evidence: "Status: failure",
      missingLogs: true,
    });
    expect(draft).toMatchObject({
      evidence: "Status: failure",
      missingLogs: true,
      truncated: false,
    });
  });

  it.each([
    { serverId: "other-host" },
    { workspaceId: "other-workspace" },
    { cwd: "/tmp/other-worktree" },
    { repoRoot: "/tmp/other-repo" },
    { branch: "other-branch" },
    { workspaceId: null },
  ])("rejects a draft after the checkout's identity changes (%o)", (change) => {
    expect(matchesRecoveryScope(scope, { ...scope })).toBe(true);
    expect(matchesRecoveryScope(scope, { ...scope, ...change })).toBe(false);
  });

  it("distinguishes new file snapshots and new rebase instances", () => {
    const conflict = {
      operation: "rebase",
      path: "conflicted.ts",
      fingerprint: "first",
      rebaseId: "1",
    };
    const key = recoveryConflictKey(conflict);
    expect(recoveryConflictKey({ ...conflict, fingerprint: "new" })).not.toBe(key);
    expect(recoveryConflictKey({ ...conflict, rebaseId: "2" })).not.toBe(key);
    expect(recoveryConflictKey({ ...conflict, operation: "merge" })).not.toBe(key);
  });

  it.each([
    [{ success: false }, true],
    [{ success: true }, false],
    [{ success: true, newHeadSha: "new", pushError: "denied" }, false],
    [{ success: false, newHeadSha: "new" }, false],
    [{ success: false, pushError: "denied" }, false],
    [{ success: false, errorCode: "STALE_HEAD_CONFLICT" }, false],
  ] as const)("classifies the structured commit result %o", (result, actionable) => {
    expect(isCommitRecoveryFailure(result)).toBe(actionable);
  });

  it("rejects a changed staging scope and ignores the order of file entries", () => {
    const tree = {
      repoRoot: scope.repoRoot,
      currentBranch: scope.branch,
      headSha: "first",
      operationState: "idle",
      staged: [
        { path: "a", status: "added" },
        { path: "b", status: "modified" },
      ],
      unstaged: [],
      untracked: [],
      conflicts: [],
      activeAgents: [],
    } satisfies CheckoutGitWorkingTree;
    const key = stagingRecoveryKey(tree);
    expect(stagingRecoveryKey({ ...tree, staged: tree.staged.toReversed() })).toBe(key);
    expect(stagingRecoveryKey({ ...tree, currentBranch: "other" })).not.toBe(key);
    expect(stagingRecoveryKey({ ...tree, headSha: "new" })).not.toBe(key);
    expect(stagingRecoveryKey({ ...tree, operationState: "merge" })).not.toBe(key);
    expect(stagingRecoveryKey({ ...tree, staged: [] })).not.toBe(key);
  });
});

describe("Legacy commit HEAD lookup", () => {
  const worktree = {
    path: scope.repoRoot,
    branchName: scope.branch,
    head: "starting-head",
    createdAt: new Date(0).toISOString(),
    containsCwd: true,
  };

  it("uses the HEAD of the checkout containing the request directory", async () => {
    const listCheckoutWorktrees = vi
      .fn()
      .mockResolvedValue([
        { ...worktree, path: "/tmp/other", head: "other-head", containsCwd: false },
        worktree,
      ]);
    await expect(readLegacyCommitHead({ listCheckoutWorktrees }, scope)).resolves.toBe(
      "starting-head",
    );
    expect(listCheckoutWorktrees).toHaveBeenCalledExactlyOnceWith(scope.cwd);
  });

  it.each([
    { containsCwd: false },
    { path: "/tmp/other" },
    { branchName: "other" },
    { head: null },
  ])("cannot prove the starting HEAD from a worktree with %o", async (change) => {
    const listCheckoutWorktrees = vi.fn().mockResolvedValue([{ ...worktree, ...change }]);
    await expect(readLegacyCommitHead({ listCheckoutWorktrees }, scope)).resolves.toBeNull();
  });

  it("keeps the starting HEAD unavailable if the host responds after the deadline", async () => {
    vi.useFakeTimers();
    try {
      const response = Promise.withResolvers<(typeof worktree)[]>();
      const listCheckoutWorktrees = vi.fn(() => response.promise);
      const baseline = readLegacyCommitHead({ listCheckoutWorktrees }, scope);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(baseline).resolves.toBeNull();
      response.resolve([worktree]);
      await expect(baseline).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

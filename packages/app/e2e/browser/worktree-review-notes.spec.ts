import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ReviewDraftComment } from "@/review";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  openChangesTreePanel,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

const REVIEW_BODY = "Review the target line";

test("review notes survive worktree edits, resolve, reload, rebind, and in-flight edits", async ({
  page,
  e2eWorkerClient,
}, testInfo) => {
  test.setTimeout(100_000);
  const repo = await createTempGitRepo("worktree-review-notes-");
  let projectId: string | undefined;
  try {
    const created = await e2eWorkerClient.createWorkspace({
      source: {
        kind: "worktree",
        cwd: repo.path,
        baseBranch: "main",
        worktreeSlug: "review-notes",
      },
    });
    if (!created.workspace) throw new Error(created.error ?? "Could not create review worktree");
    const {
      projectId: createdProjectId,
      id: workspaceId,
      workspaceDirectory: cwd,
    } = created.workspace;
    projectId = createdProjectId;
    const agent = await e2eWorkerClient.createAgent({
      provider: "mock",
      cwd: cwd,
      workspaceId: workspaceId,
      title: "Review recipient",
      workspaceRole: "main",
      modeId: "load-test",
      model: "e2e-fast-stream",
    });
    await e2eWorkerClient.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
    const reader = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "review-notes" });
    try {
      expect((await reader.findWorkspace(workspaceId))?.topic ?? null).toBeNull();
    } finally {
      await reader.close();
    }
    const gate = await gateNextAgentMessage(page);
    const filePath = path.join(cwd, "README.md");

    const refreshFile = async (content: string) => {
      await writeFile(filePath, content);
      const refreshed = await e2eWorkerClient.checkoutRefresh(cwd);
      expect(refreshed.success).toBe(true);
    };

    await refreshFile("# Temp Repo\nconst target = 1;\n");
    await setUnifiedDiff(page);
    await openAgentRoute(page, { workspaceId, agentId: agent.id });
    await waitForWorkspaceTabsVisible(page);
    await page.getByTestId("workspace-new-tab-button").filter({ visible: true }).first().click();
    await page.getByTestId("workspace-new-tab-menu-diff").filter({ visible: true }).first().click();
    await expect(page.getByTestId("diff-file-0-body")).toBeVisible();

    await addReview(page, REVIEW_BODY);
    await addReview(page, "Keep this note open");

    await test.step("a resolved note remains readable after reload", async () => {
      const resolve = page.locator('[data-testid^="review-comment-resolve-"]').filter({
        visible: true,
      });
      await expect(resolve).toHaveCount(2);
      await resolve.first().click();
      await expect(page.getByRole("button", { name: "Resolve review comment" })).toHaveCount(1);
      await expect(reviewNotesAction(page)).toBeVisible();

      await page.reload();
      await expect(page.getByTestId("working-diff-panel").filter({ visible: true })).toBeVisible();
      await reviewNotesAction(page).click();
      const list = page.getByTestId("review-comment-list-sheet");
      await expect(list).toContainText(REVIEW_BODY);
      await expect(list).not.toContainText("Keep this note open");
      await expect(page.getByText("Keep this note open", { exact: true })).toBeVisible();
      await expect(list.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("resolved-after-reload.png") });
      await list.getByRole("button", { name: "Restore", exact: true }).click();
      await expect(reviewNotesAction(page)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Resolve review comment" })).toHaveCount(2);
      await page.getByRole("button", { name: "Delete review comment" }).last().click();
      await expect(page.getByText("Keep this note open", { exact: true })).toHaveCount(0);
    });

    await test.step("insertion keeps a unique note on its target", async () => {
      await refreshFile("# Temp Repo\nconst inserted = true;\nconst target = 1;\n");
      await expect(page.getByText(REVIEW_BODY, { exact: true })).toBeVisible();
    });

    await test.step("duplicate and deletion expose the note for rebinding", async () => {
      await refreshFile(
        "# Temp Repo\nconst inserted = true;\nconst target = 1;\nconst target = 1;\n",
      );
      const listAction = reviewNotesAction(page);
      await expect(listAction).toBeVisible();
      await listAction.click();
      const list = page.getByTestId("review-comment-list-sheet");
      await expect(list).toContainText("Multiple matching lines");
      await expect(list.getByRole("button", { name: "Rebind", exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("ambiguous-note.png") });
      await rebindToFirstChangedLine(page);
      await expect(listAction).toHaveCount(0);
      await expect(page.getByText(REVIEW_BODY, { exact: true })).toBeVisible();

      await refreshFile("# Temp Repo\nconst target = 1;\nconst other = 2;\n");
      await expect(listAction).toBeVisible();
    });

    await test.step("the latest saved body survives acknowledgement", async () => {
      await reviewNotesAction(page).click();
      const list = page.getByTestId("review-comment-list-sheet");
      await expect(list).toContainText("Line unavailable in this diff");
      await rebindToFirstChangedLine(page);
      const send = page.getByRole("button", { name: "Send feedback (1)", exact: true });
      await expect(send).toBeVisible();
      await send.click();
      await expect(
        page.getByRole("button", { name: "Sending feedback (1)", exact: true }),
      ).toBeDisabled();
      const request = await gate.waitForRequest();
      expect(request.agentId).toBe(agent.id);
      expect(request.attachments).toMatchObject([
        { type: "review", comments: [{ body: REVIEW_BODY, lineNumber: 2, side: "new" }] },
      ]);
      await page.locator('[data-testid^="review-comment-edit-"]').filter({ visible: true }).click();
      await page.getByTestId("inline-review-editor-input").fill("Edited while sending");
      await page.getByTestId("inline-review-editor-save").click();
      await expect(page.getByText("Edited while sending", { exact: true })).toBeVisible();
      gate.accept();
      await expect(
        page.getByRole("button", { name: "Send feedback (1)", exact: true }),
      ).toBeVisible();
      await expect(page.getByText(REVIEW_BODY, { exact: true })).toHaveCount(0);
      await expect(page.getByText("Edited while sending", { exact: true })).toBeVisible();
    });

    await test.step("deleting the annotated copy keeps the note off the surviving identical block", async () => {
      await page.getByRole("button", { name: "Delete review comment" }).click();
      const block = [
        "before-1",
        "before-2",
        "before-3",
        "duplicate",
        "after-1",
        "after-2",
        "after-3",
      ];
      const spacer = Array.from({ length: 9 }, (_, index) => "separator-" + index);
      const text = (lines: string[]) => ["# Temp Repo", ...lines, ""].join("\n");
      const note = "First copy only";
      await refreshFile(text([...block, ...spacer, ...block]));
      await expect(page.getByLabel("README.md, +23, -0", { exact: true }).first()).toBeVisible();
      await addReview(page, note, 5);
      await refreshFile(text([...spacer, ...block]));
      await expect(reviewNotesAction(page)).toBeVisible();
      await expect(page.getByText(note, { exact: true })).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Send feedback (0)", exact: true }),
      ).toBeDisabled();
      await reviewNotesAction(page).click();
      const list = page.getByTestId("review-comment-list-sheet");
      await expect(list).toContainText(note);
      await expect(list.getByRole("button", { name: "Rebind", exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("surviving-duplicate-unbound.png") });
      await rebindToFirstChangedLine(page);
      await expect(page.getByText(note, { exact: true })).toBeVisible();
    });
  } finally {
    try {
      if (projectId) await e2eWorkerClient.removeProject(projectId);
    } finally {
      await repo.cleanup();
    }
  }
});

test("staged rename carries notes only within its worktree and staging layer", async ({
  page,
  e2eWorkerClient,
}, testInfo) => {
  test.setTimeout(100_000);
  const base = Array.from(
    { length: 24 },
    (_, index) => "export const line" + index + " = " + index + ";",
  );
  const before = base.join("\n") + "\n";
  const after = ["export const staged = 100;", ...base.slice(1)].join("\n") + "\n";
  const repo = await createTempGitRepo("staging-review-rename-", {
    files: [{ path: "old.ts", content: before }],
  });
  const projectIds = new Set<string>();
  const createWorktree = async (slug: string) => {
    const result = await e2eWorkerClient.createWorkspace({
      source: { kind: "worktree", cwd: repo.path, baseBranch: "main", worktreeSlug: slug },
    });
    if (!result.workspace) throw new Error(result.error ?? "Could not create review worktree");
    const { id: workspaceId, projectId, workspaceDirectory: cwd } = result.workspace;
    projectIds.add(projectId);
    const agent = await e2eWorkerClient.createAgent({
      provider: "mock",
      cwd,
      workspaceId,
      title: "Staging review Main Control",
      workspaceRole: "main",
      modeId: "load-test",
      model: "e2e-fast-stream",
    });
    await e2eWorkerClient.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
    return { cwd, workspaceId, agentId: agent.id };
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const refresh = async (cwd: string) =>
    expect((await e2eWorkerClient.checkoutRefresh(cwd)).success).toBe(true);
  const stagedNote = "Carry this staged note";
  const resolvedNote = "Carry this resolved note";
  const otherLayerNote = "Keep this unstaged note separate";

  try {
    const first = await createWorktree("staged-review-source");
    const second = await createWorktree("staged-review-separate");
    const reader = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "staging-note-rename",
    });
    try {
      expect(reader.getLastServerInfoMessage()?.features?.checkoutGitStagingV1).toBe(true);
      expect((await reader.findWorkspace(first.workspaceId))?.topic ?? null).toBeNull();
    } finally {
      await reader.close();
    }
    await writeFile(path.join(first.cwd, "old.ts"), after);
    git(first.cwd, "add", "--", "old.ts");
    await writeFile(
      path.join(first.cwd, "old.ts"),
      after.replace("staged = 100", "unstaged = 200"),
    );
    await refresh(first.cwd);
    await setUnifiedDiff(page);
    await openAgentRoute(page, first);
    await openChangesTreePanel(page);
    const panel = page.getByTestId("changes-tree-panel").filter({ visible: true });
    const back = panel.getByRole("button", { name: "Back to changes", exact: true });
    const oldRows = panel.getByRole("button", { name: "old.ts", exact: true });
    await expect(oldRows).toHaveCount(2);
    await oldRows.first().click();
    await addReview(page, stagedNote, 2, 44);
    await addReview(page, resolvedNote, 2, 44);
    await panel.getByRole("button", { name: "Resolve review comment" }).last().click();
    await back.click();
    await oldRows.last().click();
    await addReview(page, otherLayerNote, 2, 44);
    await expect(panel.getByText(stagedNote, { exact: true })).toHaveCount(0);
    await back.click();

    await writeFile(path.join(first.cwd, "old.ts"), after);
    git(first.cwd, "mv", "--", "old.ts", "new.ts");
    expect(git(first.cwd, "diff", "--cached", "--name-status", "-M")).toMatch(
      /^R\d+\s+old\.ts\s+new\.ts$/,
    );
    await writeFile(
      path.join(first.cwd, "new.ts"),
      after.replace("staged = 100", "unstaged = 200"),
    );
    await refresh(first.cwd);
    const renamed = panel.getByRole("button", { name: "old.ts → new.ts", exact: true });
    await renamed.click();
    await expect(panel.getByText(stagedNote, { exact: true })).toBeVisible();
    await expect(panel.getByText(otherLayerNote, { exact: true })).toHaveCount(0);
    await panel.getByTestId("review-comment-list-action").click();
    const list = page.getByTestId("review-comment-list-sheet");
    await expect(list).toContainText(resolvedNote);
    await expect(list.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("staged-rename-notes.png") });
    await list.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(panel.getByText(resolvedNote, { exact: true })).toBeVisible();
    await back.click();
    await panel.getByRole("button", { name: "new.ts", exact: true }).click();
    await expect(panel.getByTestId("diff-file-0-body")).toBeVisible();
    await expect(panel.getByText(stagedNote, { exact: true })).toHaveCount(0);
    await expect(panel.getByTestId("review-comment-list-action")).toHaveCount(0);

    await writeFile(path.join(second.cwd, "old.ts"), after);
    git(second.cwd, "mv", "--", "old.ts", "new.ts");
    git(second.cwd, "add", "--", "new.ts");
    expect(git(second.cwd, "diff", "--cached", "--name-status", "-M")).toMatch(
      /^R\d+\s+old\.ts\s+new\.ts$/,
    );
    await refresh(second.cwd);
    await openAgentRoute(page, second);
    await openChangesTreePanel(page);
    await renamed.click();
    await expect(panel.getByTestId("diff-file-0-body")).toBeVisible();
    await expect(panel.getByText(stagedNote, { exact: true })).toHaveCount(0);
    await expect(panel.getByTestId("review-comment-list-action")).toHaveCount(0);
    await openAgentRoute(page, first);
    await openChangesTreePanel(page);
    await renamed.click();
    await expect(panel.getByText(stagedNote, { exact: true })).toBeVisible();
    await expect(panel.getByText(resolvedNote, { exact: true })).toBeVisible();
  } finally {
    try {
      for (const projectId of projectIds) await e2eWorkerClient.removeProject(projectId);
    } finally {
      await repo.cleanup();
    }
  }
});

for (const outcome of ["accepted", "rejected"] as const) {
  test(`successive staged renames and a shifted line keep pending feedback until it is ${outcome}`, async ({
    page,
    e2eWorkerClient,
  }) => {
    test.setTimeout(100_000);
    const base = Array.from({ length: 60 }, (_, index) => `export const line${index} = ${index};`);
    const changed = [...base];
    changed[26] = "export const changed = 100;";
    const repo = await createTempGitRepo("staged-feedback-rename-", {
      files: [{ path: "old.ts", content: base.join("\n") + "\n" }],
    });
    let projectId: string | undefined;
    try {
      const created = await e2eWorkerClient.createWorkspace({
        source: { kind: "worktree", cwd: repo.path, baseBranch: "main", worktreeSlug: "feedback" },
      });
      if (!created.workspace) throw new Error(created.error ?? "Could not create review worktree");
      const { id: workspaceId, workspaceDirectory: cwd } = created.workspace;
      projectId = created.workspace.projectId;
      const agent = await e2eWorkerClient.createAgent({
        provider: "mock",
        cwd,
        workspaceId,
        title: "Review Main Control",
        workspaceRole: "main",
        modeId: "load-test",
        model: "e2e-fast-stream",
        featureValues: { mockPromptRejections: outcome === "rejected" ? 1 : 0 },
      });
      await e2eWorkerClient.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
      const reader = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "rename-feedback" });
      try {
        expect((await reader.findWorkspace(workspaceId))?.topic ?? null).toBeNull();
      } finally {
        await reader.close();
      }
      const gate = await gateNextAgentMessage(page);
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      const head = git("rev-parse", "HEAD");
      await writeFile(path.join(cwd, "old.ts"), changed.join("\n") + "\n");
      git("add", "--", "old.ts");
      expect((await e2eWorkerClient.checkoutRefresh(cwd)).success).toBe(true);
      await setUnifiedDiff(page);
      await openAgentRoute(page, { workspaceId, agentId: agent.id });
      const header = page.getByTestId("workspace-screen-header").filter({ visible: true });
      const tabs = page.getByTestId("workspace-tabs-row").filter({ visible: true }).first();
      await expect(header).toBeVisible();
      await expect(tabs).toBeVisible();
      await expect
        .poll(async () => {
          const [top, row] = await Promise.all([header.boundingBox(), tabs.boundingBox()]);
          if (!top || !row) return Number.POSITIVE_INFINITY;
          return Math.max(top.y + top.height, row.y + row.height) - Math.min(top.y, row.y);
        })
        .toBeLessThanOrEqual(72);
      await openChangesTreePanel(page);
      const panel = page.getByTestId("changes-tree-panel").filter({ visible: true });
      await panel.getByRole("button", { name: "old.ts", exact: true }).click();
      const note = "Send only the original review version";
      await addReview(page, note, 5, 44);
      const send = panel.getByRole("button", { name: "Send feedback (1)", exact: true });
      const sending = panel.getByRole("button", { name: /^Sending feedback/ });
      const count = outcome === "accepted" ? 2 : 1;
      const editable = "Another note that stays editable";
      if (outcome === "accepted") await addReview(page, editable, 5, 44);
      await panel.getByRole("button", { name: `Send feedback (${count})`, exact: true }).click();
      expect(await gate.waitForRequest()).toMatchObject({
        agentId: agent.id,
        attachments: [
          {
            type: "review",
            comments: [
              expect.objectContaining({ filePath: "old.ts", body: note, lineNumber: 27 }),
              ...(outcome === "accepted" ? [expect.objectContaining({ body: editable })] : []),
            ],
          },
        ],
      });

      const openRename = async (target: "middle.ts" | "new.ts") => {
        expect(git("rev-parse", "HEAD")).toBe(head);
        const [status, source, destination] = git("diff", "--cached", "--name-status", "-M").split(
          "\t",
        );
        expect(status).toMatch(/^R\d+$/);
        expect([source, destination]).toEqual(["old.ts", target]);
        expect((await e2eWorkerClient.checkoutRefresh(cwd)).success).toBe(true);
        await panel.getByRole("button", { name: `old.ts → ${target}`, exact: true }).click();
        await expect(panel.getByText(note, { exact: true })).toBeVisible();
        await expect(sending).toHaveAccessibleName(`Sending feedback (${count})`);
        await expect(sending).toBeDisabled();
      };
      const back = panel.getByRole("button", { name: "Back to changes", exact: true });
      await back.click();
      git("mv", "--", "old.ts", "middle.ts");
      await openRename("middle.ts");
      await back.click();
      git("mv", "--", "middle.ts", "new.ts");
      const shifted = [...changed];
      shifted.splice(25, 0, "export const insertionBeforeReview = 101;");
      await writeFile(path.join(cwd, "new.ts"), shifted.join("\n") + "\n");
      git("add", "--", "new.ts");
      await openRename("new.ts");
      const edited = "Edited after the staged rename";
      if (outcome === "accepted") {
        await panel.getByRole("button", { name: "Edit review comment" }).last().click();
        await page.getByTestId("inline-review-editor-input").fill(edited);
        await page.getByTestId("inline-review-editor-save").click();
        await expect(panel.getByText(edited, { exact: true })).toBeVisible();
        await expect(sending).toBeDisabled();
      }
      expect(gate.requestCount()).toBe(1);
      gate.accept();

      if (outcome === "rejected") {
        await expect(panel.getByRole("alert")).toHaveText("Requested mock prompt rejection");
        await expect(panel.getByText(note, { exact: true })).toBeVisible();
        await expect(send).toBeEnabled();
        expect(gate.requestCount()).toBe(1);
        await send.click();
        expect(await gate.waitForRequest(2)).toMatchObject({
          agentId: agent.id,
          attachments: [
            { type: "review", comments: [{ filePath: "new.ts", body: note, lineNumber: 28 }] },
          ],
        });
        gate.accept(1);
        await expect(sending).toHaveCount(0);
      } else {
        await expect(send).toBeEnabled();
        await expect(panel.getByText(edited, { exact: true })).toBeVisible();
        expect(gate.requestCount()).toBe(1);
      }
      await expect(panel.getByText(note, { exact: true })).toHaveCount(0);
      await page.setViewportSize({ width: 390, height: 844 });
      const compactHeader = page.getByTestId("compact-workspace-header");
      await expect(compactHeader).toBeVisible();
      await expect(compactHeader.getByTestId("workspace-header-second-row")).toHaveCount(0);
      await expect(page.getByTestId("workspace-tabs-row").filter({ visible: true })).toHaveCount(0);
    } finally {
      try {
        if (projectId) await e2eWorkerClient.removeProject(projectId);
      } finally {
        await repo.cleanup();
      }
    }
  });
}

const renameRejection = "Requested mock prompt rejection";
const renameReview = "This note belongs to the original file";
const renameReviewReply = "Review feedback received.";
const reviewDraftStorageKey = "@paseo:review-draft-store";

const renameTest = test.extend<{
  renameReviewWorkspace: Awaited<ReturnType<typeof openRenameReviewWorkspace>>;
}>({
  renameReviewWorkspace: async ({ page, e2eWorkerClient }, provide) => {
    const original = Array.from(
      { length: 60 },
      (_, index) => `export const line${index} = ${index};`,
    );
    // Share the whole hunk between the two files. Text matching alone cannot distinguish them.
    const other = original.map((line, index) =>
      index >= 22 && index <= 31 ? line : `export const unrelated${index} = ${index + 2000};`,
    );
    const repo = await createTempGitRepo("review-rename-ownership-", {
      files: [
        { path: "old.ts", content: original.join("\n") + "\n" },
        { path: "other.ts", content: other.join("\n") + "\n" },
      ],
    });
    let projectId: string | undefined;
    try {
      const created = await e2eWorkerClient.createWorkspace({
        source: { kind: "worktree", cwd: repo.path, baseBranch: "main", worktreeSlug: "feedback" },
      });
      if (!created.workspace) throw new Error(created.error ?? "Could not create review worktree");
      const { id: workspaceId, workspaceDirectory: cwd } = created.workspace;
      projectId = created.workspace.projectId;
      const agent = await e2eWorkerClient.createAgent({
        provider: "mock",
        cwd,
        workspaceId,
        title: "Rename Review Main Control",
        workspaceRole: "main",
        modeId: "load-test",
        model: "e2e-fast-stream",
        featureValues: { mockPromptRejections: 1, mockAssistantResponse: renameReviewReply },
      });
      await e2eWorkerClient.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
      const reader = await connectDaemonClient<DaemonClient>({
        clientIdPrefix: "review-ownership",
      });
      try {
        expect((await reader.findWorkspace(workspaceId))?.topic ?? null).toBeNull();
        const workspace = await openRenameReviewWorkspace({
          page,
          reader,
          cwd,
          workspaceId,
          agentId: agent.id,
          original,
          other,
          refresh: async () =>
            expect((await e2eWorkerClient.checkoutRefresh(cwd)).success).toBe(true),
        });
        await provide(workspace);
      } finally {
        await reader.close();
      }
    } finally {
      try {
        if (projectId) await e2eWorkerClient.removeProject(projectId);
      } finally {
        await repo.cleanup();
      }
    }
  },
});

renameTest.describe.configure({ timeout: 100_000 });

renameTest(
  "a reused staged rename path cannot inherit pending or failed review feedback",
  async ({ renameReviewWorkspace: workspace }) => {
    await workspace.sendFromMiddle();
    await expect(workspace.sending).toBeDisabled();
    await workspace.back.click();
    await workspace.moveOriginalToNew();
    await workspace.stageRename("other.ts", "middle.ts", workspace.other);
    workspace.expectRenames(["old.ts", "new.ts"], ["other.ts", "middle.ts"]);
    await workspace.refresh();

    await workspace.openRename("other.ts", "middle.ts");
    await workspace.expectNoReview();
    await workspace.back.click();
    await workspace.openRename("old.ts", "new.ts");
    await expect(workspace.note).toBeVisible();
    await expect(workspace.sending).toBeDisabled();
    workspace.gate.accept();
    await expect(workspace.error).toHaveText(renameRejection);

    await workspace.back.click();
    await workspace.openRename("other.ts", "middle.ts");
    await workspace.expectNoReview();
    await workspace.back.click();
    await workspace.openRename("old.ts", "new.ts");
    await expect(workspace.error).toHaveText(renameRejection);
    await workspace.retryAndExpectDelivery();
  },
);

renameTest(
  "a failed staged review follows its HEAD source through a full page reload",
  async ({ page, renameReviewWorkspace: workspace }) => {
    await workspace.sendFromMiddle();
    workspace.gate.accept();
    await expect(workspace.error).toHaveText(renameRejection);
    await expect(workspace.send).toBeEnabled();
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key), reviewDraftStorageKey))
      .toContain(renameReview);
    await workspace.back.click();

    await workspace.moveOriginalToNew();
    workspace.expectRenames(["old.ts", "new.ts"]);
    await workspace.refresh();
    await page.reload();
    await openChangesTreePanel(page);
    await workspace.openRename("old.ts", "new.ts");
    await workspace.retryAndExpectDelivery();
  },
);

renameTest(
  "a v3 staged review follows its anchor source when the saved path is reused",
  async ({ page, renameReviewWorkspace: workspace }) => {
    await workspace.sendFromMiddle();
    workspace.gate.accept();
    await expect(workspace.error).toHaveText(renameRejection);
    await expect(workspace.send).toBeEnabled();
    const legacyDraft = await readLegacyStagedReview(page);
    await workspace.back.click();

    await workspace.moveOriginalToNew();
    await workspace.stageRename("other.ts", "middle.ts", workspace.other);
    workspace.expectRenames(["old.ts", "new.ts"], ["other.ts", "middle.ts"]);
    await workspace.refresh();
    await page.addInitScript(({ key, value }) => localStorage.setItem(key, value), {
      key: reviewDraftStorageKey,
      value: legacyDraft,
    });
    await page.reload();
    await openChangesTreePanel(page);
    await workspace.openRename("other.ts", "middle.ts");
    await workspace.expectNoReview();
    await workspace.back.click();
    await workspace.openRename("old.ts", "new.ts");
    await workspace.retryAndExpectDelivery();
  },
);

renameTest(
  "a recovered v3 deletion note only shows and sends for the original HEAD and full patch",
  async ({ page, renameReviewWorkspace: workspace }) => {
    await workspace.stageDeletion();
    await workspace.refresh();
    await workspace.openStagedFile("old.ts");
    await addReview(page, renameReview, 2, 44);
    const legacyDraft = await readLegacyStagedReview(page, "old.ts", undefined);
    const { state } = JSON.parse(legacyDraft) as {
      state: { drafts: Record<string, ReviewDraftComment[]> };
    };
    const comment = Object.values(state.drafts)[0]![0]!;
    expect(comment.side).toBe("old");

    await page.evaluate(({ key, value }) => localStorage.setItem(key, value), {
      key: reviewDraftStorageKey,
      value: legacyDraft,
    });
    await page.reload();
    await openChangesTreePanel(page);
    await workspace.openStagedFile("old.ts");
    await expect(workspace.note).toBeVisible();
    await expect
      .poll(() => page.evaluate((key) => localStorage.getItem(key), reviewDraftStorageKey))
      .toContain("staged-deletion-review");
    await page.reload();
    await openChangesTreePanel(page);
    await workspace.openStagedFile("old.ts");
    await expect(workspace.note).toBeVisible();

    await workspace.replaceDeletionHead();
    await workspace.refresh();
    await expect(workspace.note).toHaveCount(0);
    await expect(workspace.send).toHaveCount(0);
    await page.reload();
    await openChangesTreePanel(page);
    await workspace.openStagedFile("old.ts");
    await expect(workspace.note).toHaveCount(0);
    await expect(workspace.send).toHaveCount(0);
    expect(workspace.gate.requestCount()).toBe(0);

    await workspace.restoreDeletionHead();
    await workspace.refresh();
    await expect(workspace.note).toBeVisible();
    await workspace.send.click();
    expect(await workspace.gate.waitForRequest()).toMatchObject({
      attachments: [
        {
          type: "review",
          comments: [
            {
              filePath: "old.ts",
              body: renameReview,
              side: "old",
              lineNumber: comment.lineNumber,
              context: { targetLine: { type: "remove", content: comment.anchor!.content } },
            },
          ],
        },
      ],
    });
    workspace.gate.accept();
  },
);

async function readLegacyStagedReview(
  page: Page,
  stagedPath = "middle.ts",
  anchorOldPath = stagedPath === "middle.ts" ? "old.ts" : undefined,
): Promise<string> {
  const read = () => page.evaluate((key) => localStorage.getItem(key), reviewDraftStorageKey);
  await expect.poll(read).toContain(renameReview);
  const saved = await read();
  if (!saved) throw new Error("The browser did not persist the failed review");
  const { state } = JSON.parse(saved) as {
    state: { drafts: Record<string, ReviewDraftComment[]> };
  };
  const entries = Object.entries(state.drafts);
  expect(entries).toHaveLength(1);
  const [key, comments] = entries[0]!;
  expect(JSON.parse(key)).toEqual([
    "staging-review",
    expect.any(String),
    expect.any(String),
    expect.any(String),
    "staged",
    stagedPath,
  ]);
  expect(comments).toMatchObject([
    { body: renameReview, filePath: stagedPath, anchor: { filePath: stagedPath } },
  ]);
  const {
    id,
    filePath,
    side,
    lineNumber,
    body,
    createdAt,
    updatedAt,
    anchor,
    anchorStatus,
    locationStatus,
    resolvedAt,
  } = comments[0]!;
  if (!anchor) throw new Error("The persisted review must have a line anchor");
  expect(anchor.oldPath).toBe(anchorOldPath);
  // Copy only fields that v3 persisted. In particular, the anchor predates stagedRenames.
  return JSON.stringify({
    version: 3,
    state: {
      drafts: {
        [key]: [
          {
            id,
            filePath,
            side,
            lineNumber,
            body,
            createdAt,
            updatedAt,
            anchorStatus,
            locationStatus,
            resolvedAt,
            anchor: {
              diffIdentity: anchor.diffIdentity,
              filePath: anchor.filePath,
              oldPath: anchor.oldPath,
              side: anchor.side,
              lineNumber: anchor.lineNumber,
              lineType: anchor.lineType,
              content: anchor.content,
              hunkHeader: anchor.hunkHeader,
              before: anchor.before,
              after: anchor.after,
              sourceContextUnique: anchor.sourceContextUnique,
            },
          },
        ],
      },
    },
  });
}

async function openRenameReviewWorkspace({
  page,
  reader,
  cwd,
  workspaceId,
  agentId,
  original,
  other,
  refresh,
}: {
  page: Page;
  reader: DaemonClient;
  cwd: string;
  workspaceId: string;
  agentId: string;
  original: string[];
  other: string[];
  refresh: () => Promise<void>;
}) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const head = git("rev-parse", "HEAD");
  const changedLine = "export const changed = 100;";
  const changeLines = (base: string[]) =>
    base.map((line, index) => (index === 26 ? changedLine : line));
  const stage = async (file: string, lines: string[]) => {
    await writeFile(path.join(cwd, file), lines.join("\n") + "\n");
    git("add", "--", file);
  };
  const stageRename = async (from: string, to: string, base: string[]) => {
    git("mv", "--", from, to);
    await stage(to, changeLines(base));
  };
  const expectRenames = (...expected: Array<[string, string]>) => {
    expect(git("rev-parse", "HEAD")).toBe(head);
    const renames = git("diff", "--cached", "--name-status", "-M")
      .split("\n")
      .map((line) => {
        const [status, source, target] = line.split("\t");
        expect(status).toMatch(/^R\d+$/);
        return [source, target];
      });
    expect(renames.sort()).toEqual(expected.sort());
  };
  await stageRename("old.ts", "middle.ts", original);
  expectRenames(["old.ts", "middle.ts"]);
  await refresh();
  const gate = await gateNextAgentMessage(page);
  await setUnifiedDiff(page);
  await openAgentRoute(page, { workspaceId, agentId });
  await openChangesTreePanel(page);
  const panel = page.getByTestId("changes-tree-panel").filter({ visible: true });
  const back = panel.getByRole("button", { name: "Back to changes", exact: true });
  const note = panel.getByText(renameReview, { exact: true });
  const send = panel.getByRole("button", { name: "Send feedback (1)", exact: true });
  const sending = panel.getByRole("button", { name: "Sending feedback (1)", exact: true });
  const error = panel.getByRole("alert");
  const openStagedFile = async (name: string) => {
    await panel.getByRole("button", { name, exact: true }).click();
    await expect(panel.getByTestId("diff-file-0-body")).toBeVisible();
  };
  const openRename = (from: string, to: string) => openStagedFile(`${from} → ${to}`);

  return {
    back,
    note,
    send,
    sending,
    error,
    gate,
    other,
    refresh,
    stageRename,
    expectRenames,
    openStagedFile,
    openRename,
    stageDeletion: () => {
      git("rm", "-f", "--", "middle.ts");
      expect(git("diff", "--cached", "--name-status")).toBe("D\told.ts");
    },
    replaceDeletionHead: async () => {
      const changed = [...original];
      changed[changed.length - 1] = "export const changedOutsideReviewContext = true;";
      await stage("old.ts", changed);
      git("commit", "-m", "Change a line far from the review anchor");
      git("rm", "--", "old.ts");
    },
    restoreDeletionHead: () => {
      git("restore", "--source=HEAD", "--staged", "--worktree", "--", "old.ts");
      git("switch", "--detach", head);
      git("rm", "--", "old.ts");
    },
    moveOriginalToNew: async () => {
      git("mv", "--", "middle.ts", "new.ts");
      const shifted = changeLines(original);
      shifted.splice(25, 0, "export const insertionBeforeReview = 101;");
      await stage("new.ts", shifted);
    },
    expectNoReview: async () => {
      await expect(note).toHaveCount(0);
      await expect(panel.getByTestId("review-comment-list-action")).toHaveCount(0);
      await expect(panel.getByRole("button", { name: /^(Send|Sending) feedback/ })).toHaveCount(0);
      await expect(error).toHaveCount(0);
      expect(gate.requestCount()).toBe(1);
    },
    sendFromMiddle: async () => {
      await openRename("old.ts", "middle.ts");
      await addReview(page, renameReview, 5, 44);
      await send.click();
      expect(await gate.waitForRequest()).toMatchObject({
        agentId,
        attachments: [
          {
            type: "review",
            comments: [{ filePath: "middle.ts", body: renameReview, lineNumber: 27 }],
          },
        ],
      });
    },
    retryAndExpectDelivery: async () => {
      await expect(note).toBeVisible();
      await expect(send).toBeEnabled();
      await send.click();
      const retry = await gate.waitForRequest(2);
      expect(retry).toMatchObject({
        agentId,
        attachments: [
          {
            type: "review",
            comments: [{ filePath: "new.ts", body: renameReview, lineNumber: 28 }],
          },
        ],
      });
      gate.accept(1);
      await expect(note).toHaveCount(0);
      await expect(error).toHaveCount(0);
      await expect
        .poll(async () => {
          const { entries } = await reader.fetchAgentTimeline(agentId);
          return entries.filter(
            ({ item }) => item.type === "assistant_message" && item.text === renameReviewReply,
          );
        })
        .toHaveLength(1);
      expect(gate.requestCount()).toBe(2);
    },
  };
}

async function setUnifiedDiff(page: Page) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:changes-preferences",
      JSON.stringify({ layout: "unified", wrapLines: false }),
    );
  });
}

function reviewNotesAction(page: Page) {
  return page
    .getByTestId("working-diff-panel")
    .filter({ visible: true })
    .getByTestId("review-comment-list-action");
}

async function rebindToFirstChangedLine(page: Page): Promise<void> {
  const list = page.getByTestId("review-comment-list-sheet");
  await list.getByRole("button", { name: "Rebind", exact: true }).click();
  await expect(list).not.toBeVisible();
  await expect(reviewNotesAction(page)).toHaveAccessibleName(/Select a diff line to rebind/);
  await selectFirstChangedLine(page);
}

async function addReview(
  page: Page,
  body: string,
  diffRow = 2,
  hunkActionsHeight = 0,
): Promise<void> {
  await selectDiffRow(page, diffRow, hunkActionsHeight);
  await expect(page.getByTestId("inline-review-editor")).toBeVisible();
  await page.getByTestId("inline-review-editor-input").fill(body);
  await page.getByTestId("inline-review-editor-save").click();
  await expect(page.getByText(body, { exact: true })).toBeVisible();
}

async function selectFirstChangedLine(page: Page): Promise<void> {
  await selectDiffRow(page, 2);
}

async function selectDiffRow(page: Page, diffRow: number, hunkActionsHeight = 0): Promise<void> {
  const body = page.getByTestId("diff-file-0-body");
  await expect(body).toBeVisible();
  const canvas = page.getByTestId("git-diff-canvas");
  const [bodyBounds, fontSize] = await Promise.all([
    body.boundingBox(),
    canvas.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
  ]);
  if (!bodyBounds) throw new Error("Expanded diff body has no bounds");
  const lineHeight = Math.round(fontSize * 1.5);
  await page.mouse.move(
    bodyBounds.x + 85,
    bodyBounds.y + hunkActionsHeight + lineHeight * (diffRow + 0.5),
  );
  await page.getByRole("button", { name: "Add review comment" }).click({ timeout: 8_000 });
}

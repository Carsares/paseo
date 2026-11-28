import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Locator } from "@playwright/test";
import { test, expect, type Page } from "../support/fixtures";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { getServerId } from "../support/helpers/server-id";
import { connectSeedClient, seedWorkspace } from "../support/helpers/seed-client";
import { createTempGitRepo, resolveTempRoot } from "../support/helpers/workspace";
import { buildHostWorkspaceRoute } from "../../src/utils/host-routes";

// The compact toolbar flattens every git action into one menu, and the policy keeps the actions
// it can promote to `primary` in `secondary` as well. A promoted action must still show once.
const cleanupTasks: Array<() => Promise<void>> = [];

test.afterEach(async () => {
  for (const task of cleanupTasks.splice(0)) {
    await task();
  }
});

async function createRemoteRepo(prefix: string): Promise<string> {
  const repo = await createTempGitRepo(prefix, {
    withRemote: true,
    files: [{ path: "src/app.ts", content: "export const app = 1;\n" }],
  });
  cleanupTasks.push(repo.cleanup);
  // The helper puts the bare remote inside the checkout; keep it out of the status.
  await writeFile(path.join(repo.path, ".git/info/exclude"), "remote.git/\n");
  return repo.path;
}

async function registerWorkspace(repoPath: string): Promise<string> {
  const client = await connectSeedClient();
  cleanupTasks.push(async () => {
    await client.close().catch(() => undefined);
  });
  const created = await client.createWorkspace({ source: { kind: "directory", path: repoPath } });
  if (!created.workspace) {
    throw new Error(created.error ?? `Failed to create workspace ${repoPath}`);
  }
  return created.workspace.id;
}

async function openCompactActionsMenu(page: Page, workspaceId: string) {
  const explorer = await openCompactChanges(page, workspaceId);
  await expect(explorer.getByTestId("changes-header")).toBeVisible({ timeout: 30_000 });
  const trigger = explorer.getByTestId("changes-actions-menu-trigger");
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
  const menu = page.getByTestId("changes-primary-cta-menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function openCompactChanges(page: Page, workspaceId: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
  await page.reload();
  await page.getByTestId("workspace-explorer-toggle").first().click();
  const changesTab = page.getByTestId("workspace-tab-changes_tree").filter({ visible: true });
  await expect(changesTab).toBeVisible({ timeout: 30_000 });
  await changesTab.click();
  return page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
}

async function expectActionsInOrder(menu: Locator, labels: readonly string[]) {
  const items = menu.getByRole("menuitem");
  await expect(items).toHaveCount(labels.length);
  for (const [index, label] of labels.entries()) {
    await expect(items.nth(index).getByText(label, { exact: true })).toBeVisible();
  }
}

const legacyTest = test.extend({
  e2eDaemonEnvironment: [{ PASEO_WORKBENCH_COMPAT: "1" }, { scope: "worker" }],
  e2eDaemonConfig: [
    {
      agents: {
        metadataGeneration: { providers: [{ provider: "mock", model: "e2e-fast-stream" }] },
      },
    },
    { scope: "worker" },
  ],
});

legacyTest("compact git actions menu lists a promoted Pull once", async ({ page }) => {
  const repoPath = await createRemoteRepo("compact-menu-pull-");
  cleanupTasks.push(async () => {
    execFileSync("rm", ["-rf", repoPath]);
  });

  // Advance origin so the clean checkout is behind it and Pull is the promoted action.
  const other = await mkdtemp(path.join(await resolveTempRoot(), "compact-menu-other-"));
  cleanupTasks.push(async () => {
    execFileSync("rm", ["-rf", other]);
  });
  execFileSync("git", ["clone", path.join(repoPath, "remote.git"), other], { stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "e2e@paseo.test"], { cwd: other, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Paseo E2E"], { cwd: other, stdio: "ignore" });
  await writeFile(path.join(other, "src/incoming.ts"), "export const incoming = 1;\n");
  execFileSync("git", ["add", "--all"], { cwd: other, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "Incoming commit"], { cwd: other, stdio: "ignore" });
  execFileSync("git", ["push", "origin", "main"], { cwd: other, stdio: "ignore" });
  execFileSync("git", ["fetch", "origin"], { cwd: repoPath, stdio: "ignore" });

  const workspaceId = await registerWorkspace(repoPath);
  const menu = await openCompactActionsMenu(page, workspaceId);

  await expect(menu.getByTestId("changes-menu-pull")).toHaveCount(1);
  await expectActionsInOrder(menu, ["Pull", "Push", "Pull and push", "Archive workspace"]);
});

legacyTest("compact git actions menu lists a promoted Push once", async ({ page }) => {
  const repoPath = await createRemoteRepo("compact-menu-push-");
  cleanupTasks.push(async () => {
    execFileSync("rm", ["-rf", repoPath]);
  });
  const workspaceId = await registerWorkspace(repoPath);

  // Commit so the clean checkout is ahead of origin and Push is the promoted action.
  await writeFile(path.join(repoPath, "src/mine.ts"), "export const mine = 1;\n");
  execFileSync("git", ["add", "--all"], { cwd: repoPath, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "Local commit"], { cwd: repoPath, stdio: "ignore" });

  const menu = await openCompactActionsMenu(page, workspaceId);

  await expect(menu.getByTestId("changes-menu-push")).toHaveCount(1);
  await expectActionsInOrder(menu, ["Push", "Pull", "Pull and push", "Archive workspace"]);
});

for (const retry of ["in Paseo", "outside Paseo"] as const) {
  legacyTest(`compact commit failure handoff handles a retry ${retry}`, async ({ page }) => {
    legacyTest.setTimeout(120_000);
    const workspace = await seedWorkspace({ repoPrefix: "wave1d-commit-" });
    cleanupTasks.push(workspace.cleanup);
    const cwd = workspace.repoPath;
    const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
    const gitState = async () => ({
      head: head(),
      gitIndex: await readFile(path.join(cwd, ".git/index")),
      reflog: await readFile(path.join(cwd, ".git/logs/HEAD")),
    });
    const hook = path.join(cwd, ".git/hooks/pre-commit");
    await writeFile(
      hook,
      "#!/bin/sh\nprintf 'wave1d sample check rejected commit\\n' >&2\nexit 1\n",
    );
    await chmod(hook, 0o755);
    await writeFile(path.join(cwd, "README.md"), "Wave 1D pending change\n");

    const agent = await workspace.client.createAgent({
      workspaceId: workspace.workspaceId,
      cwd,
      provider: "mock",
      title: "Legacy Main Control",
      workspaceRole: "main",
      modeId: "load-test",
      model: "e2e-fast-stream",
    });
    const reader = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "wave1d-timeline" });
    cleanupTasks.push(() => reader.close());
    expect((await reader.findWorkspace(workspace.workspaceId))?.topic ?? null).toBeNull();
    const sent = async () =>
      (await reader.fetchAgentTimeline(agent.id)).entries.filter(
        ({ item }) =>
          item.type === "user_message" && item.text.includes("wave1d sample check rejected commit"),
      );

    const menu = await openCompactActionsMenu(page, workspace.workspaceId);
    await menu.getByTestId("changes-menu-commit").click();
    const notice = page.getByTestId("git-commit-failure");
    await expect(notice).toContainText("wave1d sample check rejected commit", { timeout: 25_000 });
    const failedState = await gitState();
    expect(await sent()).toHaveLength(0);

    const open = notice.getByTestId("git-recovery-open-commit");
    const preview = page.getByTestId("git-recovery-preview");
    await open.click();
    await expect(preview).toContainText("Legacy Main Control");
    await expect(preview).toContainText("Branch: main");
    expect(await gitState()).toEqual(failedState);
    await preview.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(preview).toBeHidden();
    expect(await gitState()).toEqual(failedState);
    expect(await sent()).toHaveLength(0);

    await open.click();
    if (retry === "outside Paseo") {
      await expect(preview).toContainText("Legacy Main Control");
      await unlink(hook);
      execFileSync("git", ["add", "--", "README.md"], { cwd });
      execFileSync("git", ["commit", "-m", "Fix the rejected commit externally"], { cwd });
      const fixedState = await gitState();
      expect(fixedState.head).not.toBe(failedState.head);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" })).toBe("");
      await preview.getByTestId("git-recovery-confirm").click();
      await expect(preview.getByRole("alert")).toContainText("This Git target has changed");
      expect(await sent()).toHaveLength(0);
      expect(await gitState()).toEqual(fixedState);
      return;
    }

    await preview.getByTestId("git-recovery-confirm").click();
    await expect.poll(async () => (await sent()).length).toBe(1);
    expect(await gitState()).toEqual(failedState);

    // The original commit action still works when the user explicitly retries.
    await unlink(hook);
    if (!(await menu.isVisible())) {
      await page.getByTestId("changes-actions-menu-trigger").filter({ visible: true }).click();
    }
    await menu.getByTestId("changes-menu-commit").click();
    await expect.poll(head).not.toBe(failedState.head);
    await expect(page.getByTestId("git-commit-failure")).toBeHidden();
  });
}

test("default compact staging commit hands off a real hook failure without writing Git", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const workspace = await seedWorkspace({ repoPrefix: "wave1d-staging-" });
  cleanupTasks.push(workspace.cleanup);
  const cwd = workspace.repoPath;
  const hook = path.join(cwd, ".git/hooks/pre-commit");
  const error = "wave1d staged hook rejected commit";
  await writeFile(hook, "#!/bin/sh\nprintf 'wave1d staged hook rejected commit\\n' >&2\nexit 1\n");
  await chmod(hook, 0o755);
  await writeFile(path.join(cwd, "README.md"), "Wave 1D staged change\n");
  const reader = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "wave1d-staged" });
  cleanupTasks.unshift(() => reader.close());
  expect(reader.getLastServerInfoMessage()?.features?.checkoutGitStagingV1).toBe(true);
  expect(
    (await reader.findWorkspace(workspace.workspaceId))?.topic?.mainAgentId ?? null,
  ).toBeNull();
  const agent = await workspace.client.createAgent({
    workspaceId: workspace.workspaceId,
    cwd,
    provider: "mock",
    title: "Staging Main Control",
    workspaceRole: "main",
    modeId: "load-test",
    model: "e2e-fast-stream",
  });
  const sent = async () =>
    (await reader.fetchAgentTimeline(agent.id)).entries.filter(
      ({ item }) => item.type === "user_message" && item.text.includes(error),
    );
  const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  const gitState = async () => ({
    head: head(),
    gitIndex: await readFile(path.join(cwd, ".git/index")),
    reflog: await readFile(path.join(cwd, ".git/logs/HEAD")),
  });
  const explorer = await openCompactChanges(page, workspace.workspaceId);
  await explorer.getByRole("button", { name: "Stage all", exact: true }).click();
  const message = explorer.getByRole("textbox", { name: "Commit message", exact: true });
  await message.fill("Verify staged recovery");
  const commit = explorer.getByRole("button", { name: "Commit staged", exact: true });
  await commit.click();
  await expect(explorer.getByText(error, { exact: false })).toBeVisible();
  await expect(message).toHaveValue("Verify staged recovery");
  const afterFailure = await gitState();
  const open = explorer.getByTestId("git-recovery-open-staged-commit");
  const preview = page.getByTestId("git-recovery-preview");
  await open.click();
  await expect(preview).toContainText("Staging Main Control");
  expect(await gitState()).toEqual(afterFailure);
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(await sent()).toHaveLength(0);
  expect(await gitState()).toEqual(afterFailure);
  await open.click();
  await preview.getByTestId("git-recovery-confirm").click();
  await expect.poll(async () => (await sent()).length).toBe(1);
  expect(await gitState()).toEqual(afterFailure);

  await open.click();
  await writeFile(path.join(cwd, "README.md"), "Revised staged content, same status\n");
  execFileSync("git", ["add", "--", "README.md"], { cwd });
  const afterRestaging = await gitState();
  await preview.getByTestId("git-recovery-confirm").click();
  await expect(preview).toContainText("This Git target has changed");
  expect(await sent()).toHaveLength(1);
  expect(await gitState()).toEqual(afterRestaging);
  await preview.getByRole("button", { name: "Cancel", exact: true }).click();

  await unlink(hook);
  const refreshedExplorer = await openCompactChanges(page, workspace.workspaceId);
  await refreshedExplorer
    .getByRole("textbox", { name: "Commit message", exact: true })
    .fill("Retry with revised staged content");
  await refreshedExplorer.getByRole("button", { name: "Commit staged", exact: true }).click();
  await expect.poll(head).not.toBe(afterFailure.head);
  await expect(open).toBeHidden();
});

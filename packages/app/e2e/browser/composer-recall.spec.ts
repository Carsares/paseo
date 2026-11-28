import { expect, test, type Page } from "../support/fixtures";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  attachFileFromMenu,
  composerLocator,
  expectComposerDraft,
  expectComposerVisible,
  fillComposerDraft,
  openAttachmentMenu,
  startRunningMockAgent,
  typeIntoFocusedComposer,
} from "../support/helpers/composer";
import { expectVisibleAgentSurfacesIdle } from "../support/helpers/agent-stream";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { gateNextAgentMessage } from "../support/helpers/agent-message-gate";
import { ensureExplorerSidebar } from "../support/helpers/workspace-tabs";

test.use({ e2eDaemonEnvironment: { PASEO_WORKBENCH_COMPAT: "1" } });

function userMessages(page: Page) {
  return page.getByTestId("user-message");
}

async function sendDraftWhenReady(page: Page) {
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await pressInComposer(page, "Enter");
}

async function sendAndWaitForMessage(page: Page, text: string, expectedCount: number) {
  await fillComposerDraft(page, text);
  await sendDraftWhenReady(page);
  await expect(userMessages(page)).toHaveCount(expectedCount, { timeout: 30_000 });
  await expectComposerDraft(page, "");
}

async function pressInComposer(page: Page, key: string) {
  await composerLocator(page).press(key);
}

test.describe("Composer recall", () => {
  test("both queue edit entrances keep a review and the draft's files on resend", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    const gate = await gateNextAgentMessage(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-queued-review-",
      title: "Queued review",
      model: "one-minute-stream",
      repo: { withRemote: true, files: [{ path: ".gitignore", content: "/remote.git/\n" }] },
    });
    try {
      await writeFile(
        path.join(session.cwd, "README.md"),
        "# Temp Repo\nA line to review.\nAnother line.\n",
      );
      await session.client.checkoutRefresh(session.cwd);
      await openAgentRoute(page, { workspaceId: session.workspaceId, agentId: session.agentId });
      const changes = page.getByRole("button", { name: "Open Changes tab", exact: true });
      await expect(changes).toBeVisible({ timeout: 15_000 });
      await changes.click();
      const explorer = await ensureExplorerSidebar(page);
      await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible();
      await changes.click();
      const surface = page.getByTestId("working-diff-panel");
      const body = surface.getByTestId("diff-file-0-body");
      await expect(body).toBeVisible();
      const bounds = await body.boundingBox();
      if (!bounds) throw new Error("Expanded diff body has no bounds");
      const fontSize = await surface
        .getByTestId("git-diff-canvas")
        .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: bounds.x + 120, y: bounds.y + Math.round(fontSize * 1.5) * 2.5 }],
        });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } finally {
        await cdp.detach();
      }
      const comment = "Keep this review on the queued message.";
      await page.getByRole("textbox", { name: "Review comment" }).fill(comment);
      await page.getByRole("button", { name: "Save review comment", exact: true }).click();
      await page
        .getByTestId(`workspace-tab-agent_${session.agentId}`)
        .click({ position: { x: 12, y: 13 } });

      const review = page.getByTestId("composer-review-attachment-pill");
      const edit = page.getByRole("button", { name: "Edit queued message", exact: true });
      const mod = await page.evaluate(() =>
        navigator.platform.startsWith("Mac") ? "Meta" : "Control",
      );
      await expect(review).toBeVisible();
      await session.client.sendAgentMessage(
        session.agentId,
        "Keep running while the review is queued.",
      );
      await expect(page.getByRole("button", { name: "Send and steer", exact: true })).toBeVisible();
      await fillComposerDraft(page, "Queued review prompt");
      await pressInComposer(page, `${mod}+Enter`);
      await expect(edit).toHaveCount(1);

      await fillComposerDraft(page, "Keep my unfinished draft");
      await edit.click();
      await expectComposerDraft(page, "Keep my unfinished draft");
      await expect(edit).toHaveCount(1);
      await fillComposerDraft(page, "");
      await pressInComposer(page, "Alt+ArrowUp");
      await expectComposerDraft(page, "Queued review prompt");
      await expect(edit).toHaveCount(0);
      await expect(review).toBeVisible();
      await expect(composerLocator(page)).toBeFocused();

      await pressInComposer(page, `${mod}+Enter`);
      await expect(edit).toHaveCount(1);
      await attachFileFromMenu(page, {
        name: "draft.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("draft"),
      });
      await edit.click();
      await expect(edit).toHaveCount(0);
      await expect(review).toBeVisible();
      await expect(page.getByTestId("composer-file-attachment-pill")).toContainText("draft.txt");
      await pressInComposer(page, "Enter");
      const request = await gate.waitForRequest();
      expect(request.agentId).toBe(session.agentId);
      expect(request.text).toBe("Queued review prompt");
      expect(request.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "review",
            comments: [expect.objectContaining({ body: comment })],
          }),
          expect.objectContaining({ type: "uploaded_file", fileName: "draft.txt" }),
        ]),
      );
      gate.accept();
      await expect(userMessages(page).filter({ hasText: "Queued review prompt" })).toBeVisible();
      await expect(review).toHaveCount(0);
    } finally {
      await session.cleanup();
    }
  });

  test("Alt+Up takes only the newest editable queue item and merges its attachments into the draft", async ({
    page,
  }) => {
    const session = await startRunningMockAgent(page, {
      prefix: "composer-queued-recall-",
      model: "one-minute-stream",
      prompt: "Keep this turn active while messages are queued.",
    });
    try {
      const queued = page.getByRole("button", { name: "Edit queued message", exact: true });
      const file = (name: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) });
      const mod = await page.evaluate(() =>
        navigator.platform.startsWith("Mac") ? "Meta" : "Control",
      );
      await fillComposerDraft(page, "first queued");
      await composerLocator(page).dispatchEvent("keydown", {
        key: "Enter",
        code: "Enter",
        isComposing: true,
        metaKey: mod === "Meta",
        ctrlKey: mod === "Control",
      });
      await expectComposerDraft(page, "first queued");
      await expect(queued).toHaveCount(0);
      await pressInComposer(page, `${mod}+Enter`);
      await expect(queued).toHaveCount(1);
      await fillComposerDraft(page, "newest queued");
      await attachFileFromMenu(page, file("queued.txt"));
      await expect(page.getByTestId("composer-file-attachment-pill")).toContainText("queued.txt");
      await pressInComposer(page, `${mod}+Enter`);
      await expect(queued).toHaveCount(2);

      await fillComposerDraft(page, "unfinished");
      await pressInComposer(page, "Alt+ArrowUp");
      await expectComposerDraft(page, "unfinished");
      await expect(queued).toHaveCount(2);

      await fillComposerDraft(page, "");
      await attachFileFromMenu(page, file("draft.txt"));
      await expect(page.getByTestId("composer-file-attachment-pill")).toContainText("draft.txt");
      await pressInComposer(page, "Alt+Shift+ArrowUp");
      await expect(queued).toHaveCount(2);
      await pressInComposer(page, "Alt+ArrowUp");
      await expectComposerDraft(page, "newest queued");
      await expect(queued).toHaveCount(1);
      const files = page.getByTestId("composer-file-attachment-pill");
      await expect(files).toHaveCount(2);
      await expect(files.filter({ hasText: "draft.txt" })).toHaveCount(1);
      await expect(files.filter({ hasText: "queued.txt" })).toHaveCount(1);
      await expect(composerLocator(page)).toBeFocused();
    } finally {
      await session.cleanup();
    }
  });

  test("stashes and safely appends text from the existing composer menu on compact web", async ({
    page,
  }) => {
    const first = await seedMockAgentWorkspace({
      repoPrefix: "composer-stash-",
      title: "Stash owner",
    });
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await openAgentRoute(page, first);
      await fillComposerDraft(page, "stashed");
      await openAttachmentMenu(page);
      await page.getByTestId("message-input-attachment-menu-item-stash-text").click();
      await expectComposerDraft(page, "");

      await fillComposerDraft(page, "keep current draft");
      await openAttachmentMenu(page);
      page.once("dialog", (dialog) => dialog.dismiss());
      await page.getByTestId("message-input-attachment-menu-item-restore-text").click();
      await expectComposerDraft(page, "keep current draft");

      await openAttachmentMenu(page);
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByTestId("message-input-attachment-menu-item-restore-text").click();
      await expectComposerDraft(page, "keep current draft\n\nstashed");
      await openAttachmentMenu(page);
      await expect(page.getByTestId("message-input-attachment-menu-item-restore-text")).toHaveCount(
        0,
      );
    } finally {
      await first.cleanup();
    }
  });

  test("recalls, edits, and sends messages while keeping slash autocomplete usable", async ({
    page,
  }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "composer-recall-",
      title: "Composer recall",
    });
    try {
      await openAgentRoute(page, session);
      await expectComposerVisible(page);
      await test.step("walk sent history, edit a recalled draft, and send it", async () => {
        await sendAndWaitForMessage(page, "fix the auth bug", 1);
        await sendAndWaitForMessage(page, "add tests", 2);

        await pressInComposer(page, "ArrowUp");
        await expectComposerDraft(page, "add tests");
        await pressInComposer(page, "ArrowUp");
        await expectComposerDraft(page, "fix the auth bug");
        await pressInComposer(page, "ArrowDown");
        await expectComposerDraft(page, "add tests");
        await pressInComposer(page, "ArrowDown");
        await expectComposerDraft(page, "");

        await pressInComposer(page, "ArrowUp");
        await typeIntoFocusedComposer(page, " for login");
        await expectComposerDraft(page, "add tests for login");
        await pressInComposer(page, "ArrowUp");
        await expectComposerDraft(page, "add tests for login");

        await sendDraftWhenReady(page);
        await expect(userMessages(page)).toHaveCount(3, { timeout: 30_000 });
        await expect(userMessages(page).last()).toContainText("add tests for login");
      });
      await test.step("recall a slash message without opening its picker, then edit it", async () => {
        await expectComposerDraft(page, "");
        const reply = await session.client.waitForFinish(session.agentId, 15_000);
        expect(reply.status).toBe("idle");
        await expectVisibleAgentSurfacesIdle(page);
        await sendAndWaitForMessage(page, "/tdd", 4);

        const popover = page.getByTestId("composer-autocomplete-popover").filter({ visible: true });
        await pressInComposer(page, "ArrowUp");
        await expectComposerDraft(page, "/tdd");
        await expect(popover).toHaveCount(0);

        await typeIntoFocusedComposer(page, "x");
        await expect(popover.first()).toBeVisible({ timeout: 30_000 });
      });
    } finally {
      await session.cleanup();
    }
  });
});

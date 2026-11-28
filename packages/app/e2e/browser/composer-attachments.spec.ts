import { expect, test, type Page } from "../support/fixtures";
import { clickNewChat } from "../support/helpers/launcher";
import { expectComposerVisible } from "../support/helpers/composer";
import { expectAgentIdle } from "../support/helpers/agent-stream";
import {
  openAttachmentMenu,
  composerLocator,
  expectAttachmentSheetRowsOnTitleRail,
  openGithubPickerFromMenu,
  attachImageFromMenu,
  expectAttachmentPill,
  removeAttachmentPill,
  openImageLightbox,
  closeImageLightbox,
  pressInterruptShortcut,
  expectComposerDraft,
  expectComposerDisabled,
  expectComposerEditable,
  expectAttachButtonDisabled,
  fillComposerDraft,
  dropFileOnComposer,
  sendDraftToQueue,
  expectQueuedMessageButton,
  startRunningMockAgent,
  selectGithubOption,
  expectGithubAttachmentPill,
  openGithubWorkspace,
} from "../support/helpers/composer";
import {
  delayBrowserAgentCreatedStatus,
  openNewWorkspaceComposer,
} from "../support/helpers/new-workspace";
import { gotoAppShell } from "../support/helpers/app";
import {
  waitForSidebarHydration,
  switchWorkspaceViaSidebar,
} from "../support/helpers/workspace-ui";
import { seedWorkspace } from "../support/helpers/seed-client";
import { hasGithubAuth, createTempGithubRepo } from "../support/helpers/github-fixtures";
import { getServerId } from "../support/helpers/server-id";
import { openFileExplorer } from "../support/helpers/file-explorer";
import { attachFileFromMenu, controlFileUploadCompletion } from "../support/helpers/composer";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";

test.use({ e2eDaemonEnvironment: { PASEO_WORKBENCH_COMPAT: "1" } });

const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const TEST_IMAGE = { name: "test.png", mimeType: "image/png", buffer: MINIMAL_PNG };
const TEST_JSON = {
  name: "config.json",
  mimeType: "application/json",
  buffer: Buffer.from(JSON.stringify({ composer: "drop" })),
};

const LARGE_CLIPBOARD_TEXT = "中".repeat(10922) + "ab";

async function pasteIntoComposer(
  page: Page,
  options: { image?: boolean; inline?: boolean; text?: string } = {},
) {
  const input = composerLocator(page);
  await input.focus();
  await input.evaluate(
    (editor, { text, image, inline, png }) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      if (image) {
        const bytes = Uint8Array.from(atob(png), (ch) => ch.charCodeAt(0));
        data.items.add(new File([bytes], "paste.png", { type: "image/png" }));
      }
      if (inline) {
        const mac = navigator.platform.startsWith("Mac");
        editor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "V",
            code: "KeyV",
            metaKey: mac,
            ctrlKey: !mac,
            shiftKey: true,
            bubbles: true,
          }),
        );
      }
      const useBrowserDefault = editor.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
      );
      // Synthetic paste events have no browser default in headless Chromium.
      if (inline && useBrowserDefault) document.execCommand("insertText", false, text);
    },
    { text: LARGE_CLIPBOARD_TEXT, ...options, png: MINIMAL_PNG.toString("base64") },
  );
}

async function rejectNextFileUpload(page: Page) {
  let reject = false;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((raw) => {
      if (!reject || typeof raw !== "string") {
        browser.send(raw);
        return;
      }
      const envelope = JSON.parse(raw);
      const message = envelope.message ?? envelope;
      if (message.type === "file.upload.response") {
        reject = false;
        message.payload.file = null;
        message.payload.error = "Test upload rejected";
      }
      browser.send(JSON.stringify(envelope));
    });
  });
  return () => {
    reject = true;
  };
}

test.describe("Large text paste in the legacy workspace", () => {
  test("two large pastes wait for both uploads and send both files", async ({ page }) => {
    const upload = await controlFileUploadCompletion(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "attach-two-pastes-",
      title: "Two clipboard files",
    });
    const requests: unknown[] = [];
    const captureSend = ({ payload }: { payload: string | Buffer }) => {
      if (typeof payload !== "string") return;
      const envelope = JSON.parse(payload);
      if (envelope.message?.type === "send_agent_message_request") requests.push(envelope.message);
    };
    page.on("websocket", (socket) => socket.on("framesent", captureSend));
    try {
      await openAgentRoute(page, { workspaceId: session.workspaceId, agentId: session.agentId });
      await fillComposerDraft(page, "Read both clipboard files");
      const input = composerLocator(page);
      const ready = page.getByTestId("composer-file-attachment-pill");
      const pending = page.getByTestId("composer-pending-file-attachment");

      upload.hold();
      await pasteIntoComposer(page);
      await upload.waitForUpload();
      await pasteIntoComposer(page, { text: "b".repeat(32768) });
      await expect(ready).toContainText("pasted-text-2.txt");
      await expect(pending).toContainText("pasted-text.txt");
      await input.press("Enter");
      await expect(input).toHaveValue("Read both clipboard files");
      expect(requests).toHaveLength(0);

      upload.complete();
      await expect(pending).toHaveCount(0);
      await expect(ready).toHaveCount(2);
      await expect(page.getByTestId("composer-pasted-text-recovery")).toHaveCount(0);
      await input.press("Enter");
      await expect(
        page.getByTestId("user-message").filter({ hasText: "Read both clipboard files" }),
      ).toBeVisible();
      await expect.poll(() => requests.length).toBe(1);
      expect(requests[0]).toMatchObject({
        agentId: session.agentId,
        attachments: expect.arrayContaining([
          expect.objectContaining({
            type: "uploaded_file",
            fileName: "pasted-text.txt",
            size: 32768,
          }),
          expect.objectContaining({
            type: "uploaded_file",
            fileName: "pasted-text-2.txt",
            size: 32768,
          }),
        ]),
      });
    } finally {
      await session.cleanup();
    }
  });

  test("large paste blocks a rapid send until its file is acknowledged and preserves the selection", async ({
    page,
    withWorkspace,
  }) => {
    const upload = await controlFileUploadCompletion(page);
    const workspace = await withWorkspace({ prefix: "attach-large-paste-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    const input = composerLocator(page);
    await input.fill("retained draft");
    await input.evaluate((editor: HTMLTextAreaElement) => editor.setSelectionRange(0, 8));
    upload.hold();
    await pasteIntoComposer(page);
    await input.press("Enter");
    await upload.waitForUpload();
    await expect(page.getByTestId("composer-pending-file-attachment")).toContainText(
      "pasted-text.txt",
    );
    await expect(input).toHaveValue("retained draft");
    await expect(
      page.getByTestId("user-message").filter({ hasText: "retained draft" }),
    ).toHaveCount(0);
    upload.complete();

    const files = page.getByTestId("composer-file-attachment-pill");
    await expect(files).toHaveCount(1);
    await expect(files).toContainText("pasted-text.txt");
    await expect(input).toHaveValue("retained draft");
    expect(
      await input.evaluate((editor: HTMLTextAreaElement) => [
        editor.selectionStart,
        editor.selectionEnd,
      ]),
    ).toEqual([0, 8]);

    await pasteIntoComposer(page, { image: true });
    await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(1);
    await expect(files).toHaveCount(1);
  });

  test("large paste rejection leaves the draft, selection and old attachments intact", async ({
    page,
    withWorkspace,
  }) => {
    const reject = await rejectNextFileUpload(page);
    const workspace = await withWorkspace({ prefix: "attach-large-rejection-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await attachFileFromMenu(page, TEST_JSON);
    const files = page.getByTestId("composer-file-attachment-pill");
    await expect(files).toHaveCount(1);

    const input = composerLocator(page);
    await input.fill("before after");
    await input.evaluate((editor: HTMLTextAreaElement) => editor.setSelectionRange(0, 6));
    reject();
    await pasteIntoComposer(page);
    const recovery = page.getByTestId("composer-pasted-text-recovery");
    await expect(recovery).toBeVisible();
    await expect(input).toHaveValue("before after");
    expect(
      await input.evaluate((editor: HTMLTextAreaElement) => [
        editor.selectionStart,
        editor.selectionEnd,
      ]),
    ).toEqual([0, 6]);
    await recovery.getByRole("button", { name: "Insert as text" }).click();
    await expect(input).toHaveValue("before" + LARGE_CLIPBOARD_TEXT + " after");
    await expect(recovery).toHaveCount(0);
    await expect(files).toHaveCount(1);
    await expect(files).toContainText(TEST_JSON.name);
  });

  test("the browser paste-as-text chord keeps a large clipboard paste inline", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "attach-large-inline-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    const input = composerLocator(page);
    await pasteIntoComposer(page, { inline: true });
    await expect(input).toHaveValue(LARGE_CLIPBOARD_TEXT);
    await expect(page.getByTestId("composer-pending-file-attachment")).toHaveCount(0);
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
  });

  test("late large paste completion after switching workspaces leaves recovery with the original draft", async ({
    page,
  }) => {
    const upload = await controlFileUploadCompletion(page);
    const first = await seedWorkspace({ repoPrefix: "attach-large-original-" });
    const second = await seedMockAgentWorkspace({
      repoPrefix: "attach-large-elsewhere-",
      title: "Other paste owner",
    });
    try {
      const main = await first.client.createAgent({
        provider: "mock",
        cwd: first.repoPath,
        workspaceId: first.workspaceId,
        workspaceRole: "main",
        modeId: "load-test",
        model: "e2e-fast-stream",
        title: "Original paste owner",
      });
      await openAgentRoute(page, { workspaceId: first.workspaceId, agentId: main.id });
      await waitForSidebarHydration(page);
      await fillComposerDraft(page, "original draft");
      upload.hold();
      await pasteIntoComposer(page);
      await upload.waitForUpload();
      const openWorkspace = (workspaceId: string) =>
        switchWorkspaceViaSidebar({ page, serverId: getServerId(), workspaceId });
      await openWorkspace(second.workspaceId);
      await fillComposerDraft(page, "other draft");
      upload.complete();
      await expectComposerDraft(page, "other draft");
      await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
      await expect(page.getByTestId("composer-pasted-text-recovery")).toHaveCount(0);

      await openWorkspace(first.workspaceId);
      await expectComposerDraft(page, "original draft");
      await expect(page.getByTestId("composer-pasted-text-recovery")).toBeVisible();
      await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
    } finally {
      await second.cleanup();
      await first.cleanup();
    }
  });
  test("large paste remains recoverable when the host drops during upload", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "attach-paste-disconnected-",
      title: "Disconnected paste",
    });
    try {
      await openAgentRoute(page, session);
      await fillComposerDraft(page, "keep this draft");
      gate.holdNextServerMessage("file.upload.response");
      await pasteIntoComposer(page);
      await gate.waitForHeldServerMessage("file.upload.response");
      await gate.drop();
      await gate.waitForBlockedConnection();
      gate.restore();
      const recovery = page.getByTestId("composer-pasted-text-recovery");
      await expect(recovery).toBeVisible({ timeout: 30_000 });
      await expectComposerDraft(page, "keep this draft");
      await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
    } finally {
      gate.restore();
      await session.cleanup();
    }
  });

  test("large paste cannot attach while the agent is waiting on permission questions", async ({
    page,
  }) => {
    const upload = await controlFileUploadCompletion(page);
    const session = await seedMockAgentWorkspace({
      repoPrefix: "attach-paste-permission-",
      title: "Permission paste",
    });
    try {
      await openAgentRoute(page, session);
      await fillComposerDraft(page, "draft for after the questions");
      upload.hold();
      await pasteIntoComposer(page);
      await upload.waitForUpload();
      await session.client.sendAgentMessage(session.agentId, "Emit synthetic questions.");
      await expect(
        page.getByText("Which surface should this apply to?", { exact: true }).first(),
      ).toBeVisible();
      upload.complete();
      await expect(page.getByTestId("composer-pending-file-attachment")).toHaveCount(0);
      await session.client.cancelAgent(session.agentId);
      await expect(page.getByTestId("composer-pasted-text-recovery")).toBeVisible();
      await expectComposerDraft(page, "draft for after the questions");
      await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);
    } finally {
      await session.cleanup();
    }
  });
});

test.describe("Composer attachments", () => {
  test("selected file shows a loading attachment until upload is acknowledged", async ({
    page,
    withWorkspace,
  }) => {
    const upload = await controlFileUploadCompletion(page);
    const workspace = await withWorkspace({ prefix: "attach-upload-pending-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    upload.hold();
    await attachFileFromMenu(page, TEST_JSON);
    await upload.waitForUpload();

    const pending = page.getByTestId("composer-pending-file-attachment");
    await expect(pending).toContainText(TEST_JSON.name);
    await expect(pending.getByRole("progressbar")).toBeVisible();
    await expect(page.getByTestId("composer-file-attachment-pill")).toHaveCount(0);

    upload.complete();
    await expect(pending).toHaveCount(0);
    await expect(page.getByTestId("composer-file-attachment-pill")).toContainText(TEST_JSON.name);
    await expectComposerEditable(page);
  });

  test("compact Plus menu aligns attachment rows with its sheet title", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(60_000);
    const workspace = await withWorkspace({ prefix: "attach-sheet-rails-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);
    await page.setViewportSize({ width: 390, height: 844 });

    await openAttachmentMenu(page);

    await expectAttachmentSheetRowsOnTitleRail(page);
  });

  test("GitHub combobox does not render until the picker is opened", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(60_000);
    const workspace = await withWorkspace({ prefix: "attach-gh-lazy-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    await expect(page.getByTestId("combobox-desktop-container")).not.toBeVisible();

    await openGithubPickerFromMenu(page);

    await expect(page.getByPlaceholder("Search issues and PRs...")).toBeVisible({ timeout: 5_000 });
    await expect(
      page.getByTestId("combobox-empty-text").or(page.getByText("Searching...")),
    ).toBeVisible({ timeout: 10_000 });
  });

  test("attaches an issue and a pull request from the repository picker", async ({ page }) => {
    test.setTimeout(120_000);
    if (!hasGithubAuth()) {
      test.skip(true, "GitHub auth not available in this environment");
    }
    const ghRepo = await createTempGithubRepo({
      category: "attachments",
      issues: [{ title: "fix: attachment issue" }],
      prs: [{ title: "feat: attachment pull request", state: "open" }],
    });
    const handle = await openGithubWorkspace(page, ghRepo.prs[0].localPath);
    try {
      await clickNewChat(page);
      await expectComposerVisible(page);
      // Choose from the repository list. Newly created repositories are not
      // necessarily available in GitHub's separate text-search index yet.
      await selectGithubOption(page, "", `issue:${ghRepo.issues[0].number}`);
      await expectGithubAttachmentPill(page, ghRepo.issues[0]);
      await selectGithubOption(page, "", `change_request:${ghRepo.prs[0].number}`);
      await expectGithubAttachmentPill(page, ghRepo.prs[0]);
      await expectGithubAttachmentPill(page, ghRepo.issues[0]);
    } finally {
      await handle.cleanup();
      await ghRepo.cleanup();
    }
  });

  test.fixme("workspace-review pill suppresses on X-click and reappears after send", async () => {
    // The review attachment is created via InlineReviewEditor in surface.tsx (addComment action).
    // Automating this requires: a workspace with staged changes, navigating to the diff panel,
    // hovering the gutter "+" button, typing a comment, and submitting. A dedicated
    // helpers/review.ts with addInlineReviewComment(page, filePath, lineNumber, comment) is
    // needed before this can be exercised end-to-end.
  });

  test("attaches, previews, and removes an image before dropping a file", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(60_000);
    const workspace = await withWorkspace({ prefix: "attach-lightbox-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await expectComposerVisible(page);

    await test.step("open the available attachment choices", async () => {
      await openAttachmentMenu(page);
      await expect(page.getByTestId("message-input-attachment-menu-item-image")).toBeVisible();
      await expect(page.getByTestId("message-input-attachment-menu-item-github")).toBeVisible();
      await page.keyboard.press("Escape");
    });

    await attachImageFromMenu(page, TEST_IMAGE);
    await expectAttachmentPill(page, "composer-image-attachment-pill");

    await openImageLightbox(page);
    await closeImageLightbox(page);

    await test.step("remove the image and attach a dropped file", async () => {
      await removeAttachmentPill(page, "composer-image-attachment-pill", "Remove image attachment");
      await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
      await dropFileOnComposer(page, TEST_JSON);
      await expectAttachmentPill(page, "composer-file-attachment-pill");
    });
  });

  test("dropped JSON file renders as a file attachment in New Workspace", async ({ page }) => {
    test.setTimeout(120_000);
    const workspace = await seedWorkspace({ repoPrefix: "attach-drop-new-workspace-" });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await switchWorkspaceViaSidebar({
        page,
        serverId: getServerId(),
        workspaceId: workspace.workspaceId,
      });

      await openNewWorkspaceComposer(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });

      await dropFileOnComposer(page, TEST_JSON);

      await expectAttachmentPill(page, "composer-file-attachment-pill");
    } finally {
      await workspace.cleanup();
    }
  });

  test("submitting while agent is running queues the message and clears the draft", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "attach-queue-",
      model: "one-minute-stream",
      prompt: "Stay running for queue test.",
    });
    try {
      await fillComposerDraft(page, "queued draft text");
      await sendDraftToQueue(page);

      await expectQueuedMessageButton(page);
      await expectComposerDraft(page, "");
    } finally {
      await agent.cleanup();
    }
  });

  test("Escape interrupt cancels the running agent and preserves composer draft", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "attach-interrupt-",
      model: "ten-second-stream",
      prompt: "Stay running for interrupt test.",
    });
    try {
      await fillComposerDraft(page, "preserve me");
      await pressInterruptShortcut(page);

      await expectAgentIdle(page, 15_000);
      await expectComposerDraft(page, "preserve me");
    } finally {
      await agent.cleanup();
    }
  });

  test("Escape cancels file creation without interrupting the running agent", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "file-create-escape-",
      model: "one-minute-stream",
      prompt: "Stay running while a file draft is cancelled.",
    });
    try {
      await openFileExplorer(page);
      await page.getByTestId("files-new-file").click();
      const nameInput = page.getByTestId("file-explorer-name-input");
      await expect(nameInput).toBeVisible();

      await nameInput.press("Escape");

      await expect(nameInput).toBeHidden();
      await expect(page.getByRole("button", { name: /stop|cancel/i }).first()).toBeVisible();
    } finally {
      await agent.cleanup();
    }
  });

  test("composer is locked while new workspace agent is being created", async ({ page }) => {
    test.setTimeout(120_000);
    const serverId = getServerId();

    const agentCreatedDelay = await delayBrowserAgentCreatedStatus(page);
    const workspace = await seedWorkspace({ repoPrefix: "attach-lock-" });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: workspace.workspaceId,
      });

      await openNewWorkspaceComposer(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });
      await fillComposerDraft(page, "lock test prompt");
      const createButton = page
        .getByTestId("message-input-root")
        .getByRole("button", { name: "Create" });
      await expect(createButton).toBeVisible({ timeout: 30_000 });
      await createButton.click();

      await agentCreatedDelay.waitForCreateRequest();
      await agentCreatedDelay.waitForDelayedCreatedStatus();

      await expectComposerDisabled(page);
      await expectAttachButtonDisabled(page);

      agentCreatedDelay.release();

      await expectComposerEditable(page);
    } finally {
      agentCreatedDelay.release();
      await workspace.cleanup();
    }
  });
});

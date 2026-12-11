import type { MentionCandidate } from "@getpaseo/protocol/entity-mentions";
import { expect, test, type Page } from "../support/fixtures";
import { composerLocator, expectComposerVisible } from "../support/helpers/composer";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { expectWorkspaceTabVisible } from "../support/helpers/archive-tab";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const ALICE_CANDIDATE: MentionCandidate = {
  contactId: "contact-alice",
  displayName: "Alice",
  channel: "team-chat",
  targetType: "person",
  pluginId: "generic-messenger",
  operator: "send_message",
  identity: "user",
  identities: ["user", "bot"],
  subtitle: "Core Platform",
  deliveryPolicy: "always_confirm",
};

const MOLEI_CANDIDATE: MentionCandidate = {
  ...ALICE_CANDIDATE,
  contactId: "contact-molei",
  displayName: "莫磊",
};

const ALEX_A_CANDIDATE: MentionCandidate = {
  contactId: "contact-alex-a",
  displayName: "Alex",
  channel: "chat-a",
  targetType: "person",
  pluginId: "generic-messenger",
  operator: "send_message",
  identity: "user",
  identities: ["user", "bot"],
  subtitle: "Design",
  deliveryPolicy: "always_confirm",
};

const ALEX_B_CANDIDATE: MentionCandidate = {
  contactId: "contact-alex-b",
  displayName: "Alex",
  channel: "chat-b",
  targetType: "person",
  pluginId: "generic-messenger",
  operator: "send_message",
  identity: "user",
  identities: ["user"],
  subtitle: "Infra",
  deliveryPolicy: "group_or_external_confirm",
};

const OPS_GROUP_CANDIDATE: MentionCandidate = {
  contactId: "group-ops",
  displayName: "Ops Squad",
  channel: "incident-room",
  targetType: "group",
  pluginId: "generic-messenger",
  operator: "send_message",
  identity: "bot",
  identities: ["bot"],
  subtitle: "On-call responders",
  deliveryPolicy: "group_or_external_confirm",
};

interface MentionStubRecorder {
  mentionSearchQueries: string[];
  sentMessages: Array<{ text: string; attachments?: unknown[] }>;
}

async function installEntityMentionStub(
  page: Page,
  options: {
    entityMentionsEnabled: boolean;
    candidates?: readonly MentionCandidate[];
    holdQuery?: string;
    fileEntries?: Array<{ path: string; kind: "file" | "directory" }>;
  },
): Promise<MentionStubRecorder> {
  const recorder: MentionStubRecorder = {
    mentionSearchQueries: [],
    sentMessages: [],
  };
  const allCandidates = options.candidates ?? [ALICE_CANDIDATE, OPS_GROUP_CANDIDATE];
  const fileEntries = options.fileEntries ?? [
    { path: "src/alias.ts", kind: "file" },
    { path: "src/app.ts", kind: "file" },
  ];

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();

    ws.onMessage((message) => {
      if (typeof message === "string") {
        try {
          const parsed = JSON.parse(message) as {
            type?: string;
            message?: {
              type?: string;
              requestId?: string;
              query?: string;
              text?: string;
              attachments?: unknown[];
            };
          };
          if (
            parsed.type === "session" &&
            parsed.message?.type === "plugin.mention.search.request"
          ) {
            const query = parsed.message.query ?? "";
            const requestId = parsed.message.requestId ?? "";
            recorder.mentionSearchQueries.push(query);
            if (options.holdQuery && query === options.holdQuery) {
              return;
            }
            const matchedSourcePrefix = query.startsWith("chat:");
            const normalized = (matchedSourcePrefix ? query.slice(5) : query).toLowerCase();
            const candidates = allCandidates.filter(
              (candidate) =>
                !normalized ||
                candidate.displayName.toLowerCase().includes(normalized) ||
                candidate.channel.toLowerCase().includes(normalized),
            );
            ws.send(
              JSON.stringify({
                type: "session",
                message: {
                  type: "plugin.mention.search.response",
                  payload: {
                    requestId,
                    candidates,
                    matchedSourcePrefix,
                  },
                },
              }),
            );
            return;
          }
          if (
            parsed.type === "session" &&
            (parsed.message?.type === "send_agent_message_request" ||
              parsed.message?.type === "send_agent_message")
          ) {
            recorder.sentMessages.push({
              text: parsed.message.text ?? "",
              attachments: parsed.message.attachments,
            });
          }
        } catch {
          // Forward non-JSON frames unchanged.
        }
      }
      server.send(message);
    });

    server.onMessage((message) => {
      if (typeof message !== "string") {
        ws.send(message);
        return;
      }

      try {
        const parsed = JSON.parse(message) as {
          type?: string;
          message?: {
            type?: string;
            payload?: {
              status?: string;
              features?: Record<string, unknown>;
              entries?: Array<{ path: string; kind: string }>;
              error?: string | null;
            };
          };
        };
        if (
          parsed.type === "session" &&
          parsed.message?.type === "status" &&
          parsed.message.payload?.status === "server_info"
        ) {
          const features = { ...parsed.message.payload.features };
          if (options.entityMentionsEnabled) {
            features.entityMentions = true;
          } else {
            delete features.entityMentions;
          }
          parsed.message.payload.features = features;
          ws.send(JSON.stringify(parsed));
          return;
        }
        if (
          parsed.type === "session" &&
          parsed.message?.type === "directory_suggestions_response" &&
          parsed.message.payload
        ) {
          parsed.message.payload.entries = fileEntries;
          parsed.message.payload.error = null;
          ws.send(JSON.stringify(parsed));
          return;
        }
      } catch {
        // Forward non-JSON frames unchanged.
      }

      ws.send(message);
    });
  });

  return recorder;
}

async function openReadyMentionAgent(
  page: Page,
  options?: { expectWorkspaceTab?: boolean },
): Promise<{ cleanup: () => Promise<void> }> {
  const session = await seedMockAgentWorkspace({
    repoPrefix: "entity-mentions-",
    title: "Entity mentions test",
  });
  try {
    await openAgentRoute(page, session);
    if (options?.expectWorkspaceTab !== false) {
      await expectWorkspaceTabVisible(page, session.agentId);
    }
    await expectComposerVisible(page);
    return { cleanup: session.cleanup };
  } catch (error) {
    await session.cleanup();
    throw error;
  }
}

test.describe("Composer entity mentions", () => {
  test("gates entity search off on old hosts without entityMentions feature", async ({ page }) => {
    const recorder = await installEntityMentionStub(page, { entityMentionsEnabled: false });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      await input.fill("@al");
      const popover = page.getByTestId("composer-autocomplete-popover");
      await expect(popover.getByText("src/alias.ts", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(popover.getByText("@Alice", { exact: true })).toHaveCount(0);
      expect(recorder.mentionSearchQueries).toEqual([]);
    } finally {
      await agent.cleanup();
    }
  });

  test("routes /, ./, file:, ordinary queries, and matchedSourcePrefix correctly", async ({
    page,
  }) => {
    const recorder = await installEntityMentionStub(page, { entityMentionsEnabled: true });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      // File-only prefixes never trigger entity search
      await input.fill("@src/al");
      await expect(popover.getByText("src/alias.ts", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(popover.getByText("@Alice", { exact: true })).toHaveCount(0);

      await input.fill("@./al");
      await expect(popover.getByText("src/alias.ts", { exact: true })).toBeVisible({
        timeout: 30_000,
      });

      await input.fill("@file:al");
      await expect(popover.getByText("src/alias.ts", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      expect(recorder.mentionSearchQueries).toEqual([]);

      // Ordinary query runs concurrent entity + file search with entity candidates visible
      await input.fill("@al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(popover.getByText("team-chat", { exact: true })).toBeVisible();
      await expect(popover.getByText("Core Platform", { exact: true })).toBeVisible();
      await expect(popover.getByText("Always confirm", { exact: true })).toBeVisible();
      await expect(popover.getByText("src/alias.ts", { exact: true })).toBeVisible();
      await expect.poll(() => recorder.mentionSearchQueries).toContain("al");

      // Source-prefixed query with matchedSourcePrefix=true shows only source candidates
      await input.fill("@chat:al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(popover.getByText("src/alias.ts", { exact: true })).toHaveCount(0);
      await expect.poll(() => recorder.mentionSearchQueries).toContain("chat:al");
    } finally {
      await agent.cleanup();
    }
  });

  test("inserts @displayName, switches chip identity, and supports both chip and text deletion", async ({
    page,
  }) => {
    await installEntityMentionStub(page, { entityMentionsEnabled: true });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      await input.fill("Ping @al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("@Alice", { exact: true }).click();

      await expect(input).toHaveValue("Ping @Alice ");
      const chip = page.getByTestId("composer-mention-target-attachment-pill");
      await expect(chip).toBeVisible();
      await expect(chip).toContainText("@Alice");
      await expect(chip).toContainText("team-chat · User");

      // Identity toggle on multi-identity chip
      await chip.click();
      await expect(chip).toContainText("team-chat · Bot");
      await chip.click();
      await expect(chip).toContainText("team-chat · User");

      // Deletion mode 1: removing chip via X button removes @Alice from text
      await chip.hover();
      await page.getByRole("button", { name: "Remove @Alice" }).click();
      await expect(chip).toHaveCount(0);
      await expect(input).toHaveValue("Ping ");

      // Re-insert and test deletion mode 2: editing text removes chip
      await input.fill("Notify @al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("@Alice", { exact: true }).click();
      await expect(input).toHaveValue("Notify @Alice ");
      await expect(chip).toBeVisible();

      await input.fill("Notify @Alic");
      await expect(chip).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("renders mention candidates and chip cleanly on compact mobile layout", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installEntityMentionStub(page, { entityMentionsEnabled: true });
    const agent = await openReadyMentionAgent(page, { expectWorkspaceTab: false });

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      await input.fill("@al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(popover.getByText("team-chat", { exact: true })).toBeVisible();
      await expect(popover.getByText("Always confirm", { exact: true })).toBeVisible();

      const popoverBox = await popover.boundingBox();
      expect(popoverBox).not.toBeNull();
      expect(popoverBox!.x).toBeGreaterThanOrEqual(0);
      expect(popoverBox!.x + popoverBox!.width).toBeLessThanOrEqual(390);

      await popover.getByText("@Alice", { exact: true }).click();
      await expect(input).toHaveValue("@Alice ");

      const chip = page.getByTestId("composer-mention-target-attachment-pill");
      await expect(chip).toBeVisible();
      await expect(chip).toContainText("team-chat · User");
      await chip.click();
      await expect(chip).toContainText("team-chat · Bot");

      // On compact layout, remove button is visible without hover
      const removeButton = page.getByRole("button", { name: "Remove @Alice" });
      await expect(removeButton).toBeVisible();
      await removeButton.click();
      await expect(chip).toHaveCount(0);
      await expect(input).toHaveValue("");
    } finally {
      await agent.cleanup();
    }
  });

  test("sends structured mention metadata in text/plain attachment on submit", async ({ page }) => {
    const recorder = await installEntityMentionStub(page, { entityMentionsEnabled: true });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      await input.fill("Update @al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("@Alice", { exact: true }).click();

      const chip = page.getByTestId("composer-mention-target-attachment-pill");
      await expect(chip).toBeVisible();
      await chip.click();
      await expect(chip).toContainText("team-chat · Bot");

      await input.press("Enter");
      await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(1);
      expect(recorder.sentMessages[0]).toMatchObject({
        text: "Update @Alice",
        attachments: [
          expect.objectContaining({
            type: "text",
            mimeType: "text/plain",
            title: "@Alice",
            mention: expect.objectContaining({
              contactId: "contact-alice",
              displayName: "Alice",
              channel: "team-chat",
              targetType: "person",
              pluginId: "generic-messenger",
              operator: "send_message",
              identity: "bot",
            }),
          }),
        ],
      });
    } finally {
      await agent.cleanup();
    }
  });

  const compositionCases = [
    {
      label: "Chinese after the inserted space",
      prefix: "",
      choose: "click",
      spaces: 1,
      text: "测试消息",
    },
    {
      label: "Chinese after two spaces",
      prefix: "问一下 ",
      choose: "enter",
      spaces: 2,
      text: "帮我看下",
    },
    {
      label: "Chinese punctuation without a space",
      prefix: "问一下 ",
      choose: "click",
      spaces: 0,
      text: "，帮我看下",
    },
    { label: "Chinese body without a space", prefix: "", choose: "enter", spaces: 0, text: "测试" },
    {
      label: "Latin body without a space",
      prefix: "Forward to ",
      choose: "enter",
      spaces: 0,
      text: "test",
    },
  ];

  for (const { label, prefix, choose, spaces, text } of compositionCases) {
    test(`keeps the selected contact through Chromium composition with ${label}`, async ({
      page,
    }) => {
      const recorder = await installEntityMentionStub(page, {
        entityMentionsEnabled: true,
        candidates: [MOLEI_CANDIDATE],
      });
      const agent = await openReadyMentionAgent(page);

      try {
        const input = composerLocator(page);
        const option = page
          .getByTestId("composer-autocomplete-popover")
          .getByText("@莫磊", { exact: true });
        const chip = page.getByTestId("composer-mention-target-attachment-pill");
        await input.fill(`${prefix}@莫`);
        await expect(option).toBeVisible({ timeout: 30_000 });
        if (choose === "click") {
          await option.click();
        } else {
          await input.press("Enter");
        }
        await expect(input).toHaveValue(`${prefix}@莫磊 `);
        await expect(chip).toBeVisible();
        if (spaces === 0) await input.press("Backspace");
        if (spaces === 2) await input.press("Space");

        const base = `${prefix}@莫磊${" ".repeat(spaces)}`;
        await expect(input).toHaveValue(base);
        await input.focus();
        const cdp = await page.context().newCDPSession(page);
        const composing = text.slice(0, 2);
        await cdp.send("Input.imeSetComposition", {
          text: composing,
          selectionStart: composing.length,
          selectionEnd: composing.length,
        });
        await expect(input).toHaveValue(base + composing);
        await expect(input).toHaveJSProperty("selectionStart", base.length + composing.length);
        // Deliver the DOM selection while the composer still holds the pre-composition text.
        await input.evaluate((element) => {
          element.ownerDocument.dispatchEvent(new Event("selectionchange"));
        });
        await expect(chip).toBeVisible();
        await cdp.send("Input.insertText", { text });
        await cdp.detach();
        await expect(input).toHaveValue(base + text);
        await expect(chip).toBeVisible();

        await page.getByRole("button", { name: /^Send/i }).click();
        await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(1);
        expect(recorder.sentMessages[0]).toMatchObject({
          text: base + text,
          attachments: [
            expect.objectContaining({
              type: "text",
              mention: expect.objectContaining({ contactId: "contact-molei", displayName: "莫磊" }),
            }),
          ],
        });
      } finally {
        await agent.cleanup();
      }
    });
  }

  for (const deletion of ["name character", "chip"] as const) {
    test(`sends the edited body without a grant after deleting the selected ${deletion}`, async ({
      page,
    }) => {
      const recorder = await installEntityMentionStub(page, {
        entityMentionsEnabled: true,
        candidates: [MOLEI_CANDIDATE],
      });
      const agent = await openReadyMentionAgent(page);
      try {
        const input = composerLocator(page);
        const option = page
          .getByTestId("composer-autocomplete-popover")
          .getByText("@莫磊", { exact: true });
        const chip = page.getByTestId("composer-mention-target-attachment-pill");
        await input.fill("@莫");
        await option.click();
        await input.press("Backspace");
        await page.keyboard.insertText("测试");
        await expect(input).toHaveValue("@莫磊测试");
        await expect(chip).toBeVisible();

        const caret = deletion === "chip" ? 4 : 3;
        await input.evaluate((element: HTMLTextAreaElement, position) => {
          element.setSelectionRange(position, position);
        }, caret);
        await expect(input).toHaveJSProperty("selectionStart", caret);
        if (deletion === "chip") {
          await chip.hover();
          await page.getByRole("button", { name: "Remove @莫磊" }).click();
        } else {
          await input.press("Backspace");
        }
        const expectedText = deletion === "chip" ? "测试" : "@莫测试";
        await expect(input).toHaveValue(expectedText);
        await expect(chip).toHaveCount(0);
        if (deletion === "chip") await expect(input).toHaveJSProperty("selectionStart", 1);
        await page.getByRole("button", { name: /^Send/i }).click();
        await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(1);
        expect(recorder.sentMessages[0]).toMatchObject({ text: expectedText, attachments: [] });
      } finally {
        await agent.cleanup();
      }
    });
  }

  test("preserves range bindings across draft reload for same-name contacts and removes only the deleted one", async ({
    page,
  }) => {
    const recorder = await installEntityMentionStub(page, {
      entityMentionsEnabled: true,
      candidates: [ALEX_A_CANDIDATE, ALEX_B_CANDIDATE],
    });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      await input.fill("@alex");
      await expect(popover.getByText("chat-a", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("chat-a", { exact: true }).click();
      await expect(input).toHaveValue("@Alex ");

      await input.pressSequentially("and @alex");
      await expect(popover.getByText("chat-b", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("chat-b", { exact: true }).click();
      await expect(input).toHaveValue("@Alex and @Alex ");

      const chips = page.getByTestId("composer-mention-target-attachment-pill");
      await expect(chips).toHaveCount(2);

      // Wait briefly for debounced draft persistence, then reload to exercise async hydration
      await page.waitForTimeout(400);
      await page.reload();
      await expectComposerVisible(page);
      await expect(input).toHaveValue("@Alex and @Alex ");
      await expect(chips).toHaveCount(2);
      await expect(chips.nth(0)).toContainText("chat-a · User");
      await expect(chips.nth(1)).toContainText("chat-b · User");

      // Delete the FIRST "@Alex " -> must remove chat-a and keep chat-b
      await input.evaluate((element: HTMLTextAreaElement) => {
        element.focus();
        element.setSelectionRange(0, 6);
      });
      await input.press("Backspace");
      await expect(input).toHaveValue("and @Alex ");
      await expect(chips).toHaveCount(1);
      await expect(chips.first()).toContainText("chat-b · User");

      await input.press("Enter");
      await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(1);
      expect(recorder.sentMessages[0]).toMatchObject({
        text: "and @Alex",
        attachments: [
          expect.objectContaining({
            type: "text",
            mimeType: "text/plain",
            mention: expect.objectContaining({
              contactId: "contact-alex-b",
              channel: "chat-b",
            }),
          }),
        ],
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("displays contact name in burst tray and strips stale mention when editing staged segment", async ({
    page,
  }) => {
    const recorder = await installEntityMentionStub(page, { entityMentionsEnabled: true });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      await page.getByTestId("composer-burst-toggle").click();
      await input.fill("Ping @al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("@Alice", { exact: true }).click();
      await input.pressSequentially("about release");

      // Enter stages the segment in burst mode
      await input.press("Enter");
      const burstTray = page.getByTestId("composer-burst-tray");
      await expect(burstTray).toBeVisible();
      await expect(burstTray).toContainText("@Alice");
      await expect(burstTray).not.toContainText("File");

      // Edit the staged segment to remove @Alice
      await burstTray.getByRole("button", { name: /edit/i }).click();
      const segmentEditor = burstTray.locator("textarea, input").first();
      await expect(segmentEditor).toBeVisible();
      await segmentEditor.fill("Ping about release");
      await burstTray.getByRole("button", { name: "Save" }).click();

      await expect(burstTray).toContainText("Ping about release");
      await expect(burstTray).not.toContainText("@Alice");

      // Submit burst and verify zero stale mention attachments are sent
      await page.getByRole("button", { name: /^Send/i }).click();
      await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(1);
      expect(recorder.sentMessages[0]).toMatchObject({
        text: "Ping about release",
        attachments: [],
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("blocks confirming stale entity candidate after query changes rapidly", async ({ page }) => {
    await installEntityMentionStub(page, {
      entityMentionsEnabled: true,
      holdQuery: "alx",
    });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      await input.fill("@al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });

      // Rapidly change query to "alx" (in-flight / held) and press Enter
      await input.pressSequentially("x");
      await input.press("Enter");

      await expect(page.getByTestId("composer-mention-target-attachment-pill")).toHaveCount(0);
      await expect(input).not.toHaveValue(/@Alice/);
    } finally {
      await agent.cleanup();
    }
  });

  test("shifts selected @Alex when prepending plain-text @Alex and removes chip when original is deleted", async ({
    page,
  }) => {
    const recorder = await installEntityMentionStub(page, {
      entityMentionsEnabled: true,
      candidates: [ALEX_A_CANDIDATE],
    });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");
      const chips = page.getByTestId("composer-mention-target-attachment-pill");

      await input.fill("@alex");
      await expect(popover.getByText("chat-a", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("chat-a", { exact: true }).click();
      await expect(input).toHaveValue("@Alex ");
      await expect(chips).toHaveCount(1);

      // Move cursor to 0 and paste plain-text "@Alex " in one atomic edit before the selected mention
      await input.evaluate((element: HTMLTextAreaElement) => {
        element.focus();
        element.setSelectionRange(0, 0);
      });
      await page.keyboard.insertText("@Alex ");
      await expect(input).toHaveValue("@Alex @Alex ");
      await expect(chips).toHaveCount(1);

      // Delete the ORIGINAL selected "@Alex " at [6, 12) -> chip MUST disappear
      await input.evaluate((element: HTMLTextAreaElement) => {
        element.focus();
        element.setSelectionRange(6, 12);
      });
      await input.press("Backspace");
      await expect(input).toHaveValue("@Alex ");
      await expect(chips).toHaveCount(0);

      // Submitting the remaining hand-typed "@Alex " sends zero mention attachments
      await input.press("Enter");
      await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(1);
      expect(recorder.sentMessages[0]).toMatchObject({
        text: "@Alex",
        attachments: [],
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("preserves mention authorization with leading spaces and newlines in direct send and burst", async ({
    page,
  }) => {
    const recorder = await installEntityMentionStub(page, { entityMentionsEnabled: true });
    const agent = await openReadyMentionAgent(page);

    try {
      const input = composerLocator(page);
      const popover = page.getByTestId("composer-autocomplete-popover");

      // Case 1: Direct send with leading spaces and newline
      await input.fill(" \n  @al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("@Alice", { exact: true }).click();
      await expect(input).toHaveValue(" \n  @Alice ");

      await input.press("Enter");
      await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(1);
      expect(recorder.sentMessages[0]).toMatchObject({
        text: "@Alice",
        attachments: [
          expect.objectContaining({
            type: "text",
            mimeType: "text/plain",
            title: "@Alice",
            mention: expect.objectContaining({
              contactId: "contact-alice",
              displayName: "Alice",
              channel: "team-chat",
            }),
          }),
        ],
      });

      // Case 2: Burst send with leading spaces and newline
      await page.getByTestId("composer-burst-toggle").click();
      await input.fill(" \n  @al");
      await expect(popover.getByText("@Alice", { exact: true })).toBeVisible({ timeout: 30_000 });
      await popover.getByText("@Alice", { exact: true }).click();
      await expect(input).toHaveValue(" \n  @Alice ");

      await page.getByRole("button", { name: /^Send/i }).click();
      await expect.poll(() => recorder.sentMessages.length, { timeout: 15_000 }).toBe(2);
      expect(recorder.sentMessages[1]).toMatchObject({
        text: "@Alice",
        attachments: [
          expect.objectContaining({
            type: "text",
            mimeType: "text/plain",
            title: "@Alice",
            mention: expect.objectContaining({
              contactId: "contact-alice",
              displayName: "Alice",
              channel: "team-chat",
            }),
          }),
        ],
      });
    } finally {
      await agent.cleanup();
    }
  });
});

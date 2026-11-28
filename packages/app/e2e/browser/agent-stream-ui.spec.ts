import type {
  AgentStreamMessage,
  FetchAgentTimelineResponseMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { test, expect, type Page } from "../support/fixtures";
import {
  awaitAssistantMessage,
  expectAgentIdle,
  expectInlineWorkingIndicator,
  expectRunningAgentChrome,
  expectTurnCopyButton,
  expectScrollFollowsNewContent,
} from "../support/helpers/agent-stream";
import {
  expectScrollStaysFixed,
  clickToolCallBesideScrollToBottomButton,
  readScrollMetrics,
  scrollAgentChatToBottom,
  scrollChatAwayFromBottom,
  waitForScrollableChat,
} from "../support/helpers/agent-bottom-anchor";
import { delayCreatedAgentInitialTailResponse } from "../support/helpers/agent-timeline-gate";
import { selectModel } from "../support/helpers/app";
import { clickNewChat } from "../support/helpers/launcher";
import { expectComposerVisible, startRunningMockAgent } from "../support/helpers/composer";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { withDirectoryPlugin } from "../support/helpers/plugin-timeline";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  seedRunningMockAgentWorkspace,
} from "../support/helpers/mock-agent";

const SCROLL_AWAY_MIN_SCROLLABLE_DISTANCE = 360;
const REVIEW_PROMPT = "Emit 2 tool agent stream updates.";
const REVIEW_PROGRESS = "I am checking the delegated review.";
const TOOL_RESULT_PLUGIN = `import React from "react";
import { Text } from "react-native";
import { z } from "zod";

export default function contribute(client) {
  client.addTimelineTransformer({
    id: "terminal-tool",
    query: { itemType: "tool_call" },
    transform({ item }) {
      if (item.callId !== "stats-terminal") return undefined;
      return { items: [{ type: "plugin", kind: "terminal", version: 1, data: {} }] };
    },
  });
  client.addTimelineRenderer({
    kind: "terminal", version: 1, schema: z.object({}),
    Component: () => <Text testID="stats-terminal-plugin">Plugin tool result</Text>,
  });
  return () => {};
}`;

async function selectChatDisplay(page: Page, label: "Full" | "Hide Successful" | "Zen") {
  await page.goto("/settings/chat");
  await page.getByRole("button", { name: /^Chat display:/ }).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
  await expect(page.getByRole("button", { name: `Chat display: ${label}` })).toBeVisible();
}

async function holdReadCompletions(page: Page, agentId: string) {
  const completions: Array<{ complete: () => void; resume: () => void }> = [];
  let ordinal = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    const held: Array<string | Buffer> = [];
    let blocking = false;
    server.onMessage((message) => {
      if (blocking) {
        held.push(message);
        return;
      }
      const session = JSON.parse(String(message)).message;
      const payload = session?.payload;
      const item = payload?.event?.item;
      if (
        session?.type !== "agent_stream" ||
        payload?.agentId !== agentId ||
        item?.type !== "tool_call" ||
        item.status !== "completed" ||
        item.detail?.type !== "shell" ||
        !item.callId?.includes(":stress:")
      ) {
        browser.send(message);
        return;
      }
      // Use the mock provider's two tool frames as updates to the same call.
      const running = item.callId.endsWith(":0");
      item.callId = item.callId.replace(/:1$/, ":0");
      item.name = "read";
      item.detail = { type: "read", filePath: "conversation-list.tsx", content: "Sample file." };
      if (running) {
        item.status = "running";
        browser.send(JSON.stringify({ type: "session", message: session }));
        return;
      }
      if (++ordinal === 2) {
        item.status = "failed";
        item.error = "Synthetic read failure";
      }
      blocking = true;
      completions.push({
        complete: () => browser.send(JSON.stringify({ type: "session", message: session })),
        resume: () => {
          blocking = false;
          for (const follower of held.splice(0)) browser.send(follower);
        },
      });
    });
  });
  return async () => {
    await expect.poll(() => completions.length).toBeGreaterThan(0);
    const { complete, resume } = completions.shift()!;
    complete();
    return resume;
  };
}

async function showDelegationReceipt(page: Page, mainId: string, childId: string) {
  const serverId = getServerId();
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((message) => {
      const envelope = JSON.parse(String(message)) as {
        message?: FetchAgentTimelineResponseMessage;
      };
      const timeline = envelope.message;
      if (
        timeline?.type !== "fetch_agent_timeline_response" ||
        timeline.payload.agentId !== mainId
      ) {
        browser.send(message);
        return;
      }
      const { entries } = timeline.payload;
      // Use the mock tool frames for a structured receipt and an intermediate reply.
      const prompt = entries.find(
        ({ item }) => item.type === "user_message" && item.text === REVIEW_PROMPT,
      )?.item;
      const rootMessageId = prompt?.type === "user_message" ? prompt.messageId : undefined;
      if (!rootMessageId) {
        browser.send(message);
        return;
      }
      for (const entry of entries) {
        if (entry.item.type !== "tool_call") continue;
        if (entry.item.callId.endsWith(":stress:1")) {
          entry.item = {
            type: "assistant_message",
            text: REVIEW_PROGRESS,
            messageId: `${rootMessageId}:review-progress`,
          };
          entry.collapsed = ["identity"];
          continue;
        }
        if (!entry.item.callId.endsWith(":stress:0")) continue;
        entry.item.name = "mcp__paseo__create_agent";
        entry.item.detail = {
          type: "unknown",
          input: null,
          output:
            entry.item.status === "completed"
              ? {
                  content: [],
                  structuredContent: {
                    agentId: childId,
                    topicDelegation: {
                      rootMessageId,
                      agentId: childId,
                      serverId,
                      messageId: "review-dispatch",
                    },
                  },
                }
              : null,
        };
      }
      browser.send(JSON.stringify(envelope));
    });
  });
}

async function routeLegacyAgentStream(page: Page, agentId: string) {
  let emit:
    | ((event: AgentStreamMessage["payload"]["event"], timestamp: string) => void)
    | undefined;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((raw) => {
      const { message } = JSON.parse(String(raw)) as { message?: SessionOutboundMessage };
      if (
        message?.type === "agent.timeline.set_subscription.response" &&
        message.payload.agentIds.includes(agentId)
      ) {
        const subscriptionId = message.payload.subscriptionId;
        emit = (event, timestamp) => {
          const stream: AgentStreamMessage = {
            type: "agent_stream",
            payload: { agentId, subscriptionId, event, timestamp },
          };
          browser.send(JSON.stringify({ type: "session", message: stream }));
        };
      }
      browser.send(raw);
    });
  });
  return async (previous?: typeof emit) => {
    await expect.poll(() => emit !== undefined && emit !== previous).toBe(true);
    return emit!;
  };
}

function emitLegacyReplies(
  emit: (event: AgentStreamMessage["payload"]["event"], timestamp: string) => void,
  startedAt: number,
) {
  for (const [index, text] of [
    "Background reply in progress.",
    "Background reply finished.",
  ].entries()) {
    emit(
      {
        type: "timeline",
        provider: "mock",
        item: { type: "assistant_message", messageId: `background-reply-${index}`, text },
      },
      new Date(startedAt + index + 1).toISOString(),
    );
  }
}

async function expectLegacyBoundarySaved(page: Page, agentId: string) {
  const saved = () =>
    page.evaluate(
      (id) => localStorage.getItem("@paseo:zen-legacy-turn-boundaries-v1")?.includes(id),
      agentId,
    );
  await expect.poll(saved).toBe(true);
}

async function routeToolOnlyTimeline(page: Page, agentId: string) {
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    server.onMessage((message) => {
      const envelope = JSON.parse(String(message)) as {
        message?: FetchAgentTimelineResponseMessage;
      };
      const timeline = envelope.message;
      if (
        timeline?.type !== "fetch_agent_timeline_response" ||
        timeline.payload.agentId !== agentId
      ) {
        browser.send(message);
        return;
      }
      const terminal = timeline.payload.entries.find(
        ({ item }) => item.type === "assistant_message" && item.text === "Completed 2 commands",
      );
      if (terminal) {
        terminal.item = {
          type: "tool_call",
          callId: "stats-terminal",
          name: "Bash",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "pwd", exitCode: 0 },
        };
        terminal.turnMetrics = [{ label: "Completed work", value: "12 files" }];
        terminal.collapsed = [];
        terminal.timestamp = new Date(Date.parse(terminal.timestamp) + 5_000).toISOString();
      }
      browser.send(JSON.stringify(envelope));
    });
  });
}

test.describe("Agent stream UI", () => {
  for (const { layout, width, height } of [
    { layout: "desktop", width: 1440, height: 900 },
    { layout: "narrow", width: 390, height: 844 },
  ]) {
    test(`workspace menu switches chat display on ${layout}`, async ({ page }, testInfo) => {
      test.setTimeout(90_000);
      const agent = await seedMockAgentWorkspace({
        repoPrefix: "stream-chat-display-menu-",
        title: "Chat display menu",
      });
      try {
        await page.setViewportSize({ width, height });
        await page.addInitScript(() => {
          const key = "@paseo:app-settings";
          const marker = "@paseo:e2e-chat-display-menu-seeded";
          if (sessionStorage.getItem(marker)) return;
          localStorage.setItem(
            key,
            JSON.stringify({ chatDisplay: "collapseTurns", language: "en" }),
          );
          sessionStorage.setItem(marker, "true");
        });
        const completeRead = await holdReadCompletions(page, agent.agentId);
        await openAgentRoute(page, agent);
        await expectComposerVisible(page);

        const isNarrow = layout === "narrow";
        const headerId = isNarrow ? "compact-workspace-header" : "workspace-screen-header";
        const menuId = isNarrow ? "workspace-header-menu-content" : "workspace-header-menu";
        const header = page.getByTestId(headerId).filter({ visible: true });
        const tabs = page.getByTestId("workspace-tabs-row").filter({ visible: true });
        const trigger = header.getByTestId("workspace-header-menu-trigger");
        const menu = page.getByTestId(menuId).filter({ visible: true });
        const full = menu.getByRole("menuitem", { name: "Full", exact: true });
        const hideSuccessful = menu.getByRole("menuitem", { name: "Hide Successful", exact: true });
        const zen = menu.getByRole("menuitem", { name: "Zen", exact: true });

        await expect(header).toHaveCount(1);
        await expect(trigger).toBeVisible();
        await trigger.click();
        await expect(
          menu.getByText("Chat display · Collapse turns", { exact: true }),
        ).toBeVisible();
        await expect(menu.getByRole("menuitem", { name: /^Collapse / })).toHaveCount(0);
        for (const option of [full, hideSuccessful, zen]) {
          await expect(option).toBeEnabled();
          await expect(option).toHaveAttribute("aria-checked", "false");
        }
        await full.click();
        await expect(menu).toHaveCount(0);
        await trigger.click();
        await expect(full).toHaveAttribute("aria-checked", "true");
        await full.click();

        const chat = page.getByTestId("agent-chat-scroll").filter({ visible: true });
        const tool = chat
          .getByTestId("tool-call-badge")
          .filter({ hasText: "conversation-list.tsx" });
        const reply = chat.getByText("Completed 2 commands", { exact: true });
        await agent.client.sendAgentMessage(agent.agentId, REVIEW_PROMPT);
        await expect(tool).toBeVisible();
        const resume = await completeRead();
        resume();
        await expect(reply).toBeVisible();
        await expect(tool).toBeVisible();

        await trigger.click();
        await hideSuccessful.click();
        await expect(chat.getByTestId("turn-summary")).toBeVisible();
        await expect(tool).toHaveCount(0);
        await trigger.click();
        await expect(full).toHaveAttribute("aria-checked", "false");
        await expect(hideSuccessful).toHaveAttribute("aria-checked", "true");
        await zen.click();
        await expect(chat.getByTestId("turn-summary")).toHaveCount(0);
        await expect(reply).toBeVisible();

        await page.reload();
        await expect(reply).toBeVisible();
        await trigger.click();
        await expect(hideSuccessful).toHaveAttribute("aria-checked", "false");
        await expect(zen).toHaveAttribute("aria-checked", "true");
        await page.screenshot({ path: testInfo.outputPath("chat-display-menu.png") });
        await full.click();
        await expect(menu).toHaveCount(0);

        if (isNarrow) {
          await expect(header.getByTestId("workspace-header-second-row")).toHaveCount(0);
          await expect(tabs).toHaveCount(0);
        } else {
          await expect(tabs).toHaveCount(1);
          await expect
            .poll(async () => {
              const [top, row] = await Promise.all([header.boundingBox(), tabs.boundingBox()]);
              if (!top || !row) return Number.POSITIVE_INFINITY;
              return Math.max(top.y + top.height, row.y + row.height) - Math.min(top.y, row.y);
            })
            .toBeLessThanOrEqual(72);
        }
      } finally {
        await agent.cleanup();
      }
    });
  }

  test("chat display folds only successful work and preserves pending actions", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "stream-chat-display-",
      title: "Chat display outcomes",
    });
    try {
      await selectChatDisplay(page, "Hide Successful");
      await page.reload();
      await expect(
        page.getByRole("button", { name: "Chat display: Hide Successful" }),
      ).toBeVisible();
      const completeRead = await holdReadCompletions(page, agent.agentId);
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      const chat = page.getByTestId("agent-chat-scroll");
      const tool = chat.getByTestId("tool-call-badge").filter({ hasText: "conversation-list.tsx" });
      const summary = chat.getByTestId("turn-summary").last();

      await agent.client.sendAgentMessage(agent.agentId, REVIEW_PROMPT);
      await expect(tool.last()).toBeVisible();
      await expect(summary).toHaveCount(0);
      const resumeSuccess = await completeRead();
      await expect(summary).toBeVisible();
      await expect(tool).toHaveCount(0);
      await summary.click();
      await expect(tool).toBeVisible();
      await summary.click();
      await expect(tool).toHaveCount(0);
      resumeSuccess();
      await agent.client.waitForFinish(agent.agentId, 15_000);

      await agent.client.sendAgentMessage(
        agent.agentId,
        `${REVIEW_PROMPT} Keep the failed read visible.`,
      );
      await expect(tool.last()).toBeVisible();
      const runningRow = await tool
        .last()
        .locator("xpath=ancestor::*[@data-message-id]")
        .first()
        .getAttribute("data-message-id");
      expect(runningRow).toBeTruthy();
      const resumeFailure = await completeRead();
      const failed = chat
        .locator(`[data-message-id="${runningRow}"]`)
        .getByTestId("tool-call-badge");
      await expect(failed).toBeVisible();
      await failed.click();
      await expect(chat.getByText("Synthetic read failure", { exact: true })).toBeVisible();
      resumeFailure();
      await agent.client.waitForFinish(agent.agentId, 15_000);

      await agent.client.sendAgentMessage(agent.agentId, "Emit synthetic questions.");
      await expect(
        chat.getByText("Which surface should this apply to?", { exact: true }),
      ).toBeVisible();
      await selectChatDisplay(page, "Zen");
      await openAgentRoute(page, agent);
      await expect(
        chat.getByText("Which surface should this apply to?", { exact: true }),
      ).toBeVisible();
      await expect(chat.getByText("Completed 2 commands", { exact: true }).last()).toBeVisible();
    } finally {
      await agent.cleanup();
    }
  });

  test("Zen keeps Open subagent on the matching prompt in a Main Control without a topic", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "stream-zen-legacy-main-" });
    try {
      const common = {
        workspaceId: workspace.workspaceId,
        cwd: workspace.repoPath,
        provider: "mock",
        modeId: "load-test",
        model: "e2e-fast-stream",
      };
      const main = await workspace.client.createAgent({
        ...common,
        workspaceRole: "main",
        title: "Legacy Main Control",
        initialPrompt: REVIEW_PROMPT,
      });
      const child = await workspace.client.createAgent({
        ...common,
        title: "Delegated reviewer",
        initialPrompt: "Review the patch.",
        featureValues: { mockAssistantResponse: "Delegated review complete." },
      });
      await workspace.client.setAgentParent(child.id, main.id);
      await workspace.client.waitForFinish(main.id, 15_000);
      await workspace.client.waitForFinish(child.id, 15_000);

      await showDelegationReceipt(page, main.id, child.id);
      await selectChatDisplay(page, "Zen");
      await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: main.id });
      const chat = page.getByTestId("agent-chat-scroll").filter({ visible: true });
      const prompt = chat.getByText(REVIEW_PROMPT, { exact: true });
      const row = prompt.locator("xpath=ancestor::*[@data-message-id]").first();
      await expect(chat.getByTestId(/^topic-thread-card-/)).toHaveCount(0);
      await expect(chat.getByText("Completed 2 commands", { exact: true })).toBeVisible();
      await expect(chat.getByText(REVIEW_PROGRESS, { exact: true })).toHaveCount(0);
      await row.getByRole("button", { name: "Open subagent", exact: true }).click();
      await expect(chat.getByText("Delegated review complete.", { exact: true })).toBeVisible();
    } finally {
      await workspace.cleanup();
    }
  });

  test("Zen keeps both answers after an unprompted legacy reply finishes in a hidden tab and after refresh", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "stream-zen-legacy-reply-",
      title: "Legacy background reply",
      initialPrompt: REVIEW_PROMPT,
    });
    try {
      await agent.client.waitForFinish(agent.agentId, 15_000);
      await selectChatDisplay(page, "Full");
      const awaitLegacyStream = await routeLegacyAgentStream(page, agent.agentId);
      await openAgentRoute(page, agent);
      const chat = page.getByTestId("agent-chat-scroll").filter({ visible: true });
      const old = chat.getByText("Completed 2 commands", { exact: true });
      const draft = chat.getByText("Background reply in progress.", { exact: true });
      const final = chat.getByText("Background reply finished.", { exact: true });
      await expect(old).toBeVisible();
      const emit = await awaitLegacyStream();
      const originalTab = page
        .getByTestId(`workspace-tab-agent_${agent.agentId}`)
        .filter({ visible: true });
      await clickNewChat(page);
      await expect(originalTab).toHaveAttribute("aria-selected", "false");
      await expect(old).toHaveCount(0);
      const startedAt = Date.now();
      emit({ type: "turn_started", provider: "mock" }, new Date(startedAt).toISOString());
      emitLegacyReplies(emit, startedAt);
      emit({ type: "turn_completed", provider: "mock" }, new Date(startedAt + 3).toISOString());
      await expectLegacyBoundarySaved(page, agent.agentId);
      await expect(originalTab).toHaveAttribute("aria-selected", "false");
      await originalTab.click();
      await expect(old).toBeVisible();
      await expect(draft).toBeVisible();
      await expect(final).toBeVisible();
      await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
      const menu = page.getByTestId("workspace-header-menu").filter({ visible: true });
      const trigger = page.getByTestId("workspace-header-menu-trigger").filter({ visible: true });
      await trigger.click();
      await expect(menu.getByRole("menuitem", { name: "Full", exact: true })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await menu.getByRole("menuitem", { name: "Zen", exact: true }).click();
      await expect(old).toBeVisible();
      await expect(final).toBeVisible();
      await expect(draft).toHaveCount(0);
      await expect(chat.getByTestId("user-message")).toHaveCount(1);

      await page.reload();
      await expect(old).toBeVisible();
      // Replay only the rows after reconnect. The open/close frames were already delivered.
      emitLegacyReplies(await awaitLegacyStream(emit), startedAt);
      await expect(final).toBeVisible();
      await expect(old).toBeVisible();
      await expect(draft).toHaveCount(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("a plugin tool result keeps one turn statistic when opened or folded", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "stream-plugin-turn-stats-",
      title: "Plugin tool result stats",
      initialPrompt: REVIEW_PROMPT,
    });
    try {
      await agent.client.waitForFinish(agent.agentId, 15_000);
      await selectChatDisplay(page, "Hide Successful");
      await routeToolOnlyTimeline(page, agent.agentId);
      await withDirectoryPlugin({
        pluginId: "tool-terminal-stats-e2e",
        source: TOOL_RESULT_PLUGIN,
        run: async () => {
          await openAgentRoute(page, agent);
          const chat = page.getByTestId("agent-chat-scroll").filter({ visible: true });
          const summary = chat.getByTestId("turn-summary");
          const plugin = chat.getByTestId("stats-terminal-plugin");
          const stats = chat.getByTestId("turn-metrics-trigger");
          const details = page.getByTestId("turn-metrics-details");
          const timing = chat.getByTestId("turn-footer-timing-label");
          await expect(timing).toHaveText(/^Worked for /);
          const duration = await timing.innerText();
          const expectStats = async (expanded: boolean) => {
            await expect(summary).toBeVisible();
            await expect(plugin).toHaveCount(expanded ? 1 : 0);
            await expect(stats).toHaveCount(1);
            await expect(timing).toHaveCount(1);
            await expect(timing).toHaveText(duration);
            await stats.hover();
            await expect(details.getByText("12 files", { exact: true })).toBeVisible();
          };
          await expectStats(false);
          await summary.click();
          await expectStats(true);
          await summary.click();
          await expectStats(false);
        },
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps running agent chrome after page refresh", async ({ page }) => {
    const title = "Running agent refresh";
    const agent = await seedRunningMockAgentWorkspace({
      repoPrefix: "stream-running-refresh-",
      title,
      model: "five-minute-stream",
      initialPrompt: "Stay running while the page refreshes.",
    });
    try {
      await openAgentRoute(page, agent);
      await expectRunningAgentChrome(page, title);

      await page.reload();

      await expectRunningAgentChrome(page, title);
    } finally {
      await agent.cleanup();
    }
  });

  test("auto-scroll sticks to bottom across token bursts", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "stream-scroll-",
      model: "one-minute-stream",
      prompt: "Stream for auto-scroll test.",
    });
    try {
      await awaitAssistantMessage(page);
      await expectScrollFollowsNewContent(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps the active Markdown root mounted across streamed text updates", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "stream-markdown-root-",
      model: "one-minute-stream",
      prompt: "Stream for Markdown root stability test.",
    });
    try {
      const assistantMessage = page.getByTestId("assistant-message").last();
      await expect(assistantMessage).toContainText("walking through", { timeout: 30_000 });

      const activeBlock = assistantMessage.locator(":scope > *").last();
      const initialText = (await activeBlock.textContent()) ?? "";
      const activeBlockHandle = await activeBlock.elementHandle();
      if (!activeBlockHandle) {
        throw new Error("Expected the active assistant message to contain a block");
      }
      const markdownRoot = await activeBlock.locator(":scope > *").first().elementHandle();
      if (!markdownRoot) {
        throw new Error("Expected the active assistant block to contain a Markdown root");
      }

      await page.evaluate((block) => {
        const evidence = { addedNodes: 0, characterDataMutations: 0, removedNodes: 0 };
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            evidence.addedNodes += record.addedNodes.length;
            evidence.removedNodes += record.removedNodes.length;
            if (record.type === "characterData") evidence.characterDataMutations += 1;
          }
        });
        observer.observe(block, { characterData: true, childList: true, subtree: true });
        Object.assign(window, {
          __markdownRootEvidence: evidence,
          __markdownRootObserver: observer,
        });
      }, activeBlockHandle);

      await expect
        .poll(async () => ((await activeBlock.textContent()) ?? "").length)
        .toBeGreaterThan(initialText.length + 80);

      const evidence = await page.evaluate((root) => {
        const state = window as typeof window & {
          __markdownRootEvidence?: {
            addedNodes: number;
            characterDataMutations: number;
            removedNodes: number;
          };
          __markdownRootObserver?: MutationObserver;
        };
        state.__markdownRootObserver?.disconnect();
        const messages = document.querySelectorAll('[data-testid="assistant-message"]');
        const message = messages.item(messages.length - 1);
        const block = message?.lastElementChild;
        return {
          ...state.__markdownRootEvidence,
          connected: root.isConnected,
          sameRoot: block?.firstElementChild === root,
        };
      }, markdownRoot);

      await testInfo.attach("markdown-root-stability", {
        body: JSON.stringify(evidence, null, 2),
        contentType: "application/json",
      });
      expect(evidence.connected).toBe(true);
      expect(evidence.sameRoot).toBe(true);
      expect(
        evidence.removedNodes,
        `Streaming Markdown replaced mounted descendants: ${JSON.stringify(evidence)}`,
      ).toBe(0);
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps the viewport fixed after the user scrolls away during a stream", async ({ page }) => {
    test.setTimeout(120_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "stream-scroll-away-",
      title: "Scroll-away anchor",
      model: "five-minute-stream",
      initialPrompt: "emit 120 agent stream updates for scroll-away setup.",
    });
    try {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      await openAgentRoute(page, {
        workspaceId: agent.workspaceId,
        agentId: agent.agentId,
      });
      await expectComposerVisible(page);
      await agent.client.sendAgentMessage(agent.agentId, "Stream for scroll-away anchor test.");
      await expect(page.getByRole("button", { name: /stop|cancel/i }).first()).toBeVisible({
        timeout: 30_000,
      });
      await awaitAssistantMessage(page);
      await waitForScrollableChat(page, {
        minScrollableDistance: SCROLL_AWAY_MIN_SCROLLABLE_DISTANCE,
        timeout: 30_000,
      });
      const baseline = await scrollChatAwayFromBottom(page, {
        deltaY: -900,
        minDistanceFromBottom: 300,
      });
      await expectScrollStaysFixed(page, baseline, { durationMs: 30_000 });

      const finalMetrics = await readScrollMetrics(page);
      expect(finalMetrics.contentHeight).toBeGreaterThan(baseline.contentHeight);
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps the viewport fixed when delayed authoritative history arrives after scroll-away", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(180_000);
    const timelineGate = await delayCreatedAgentInitialTailResponse(page);
    const workspace = await withWorkspace({
      prefix: "stream-scroll-away-delayed-history-",
    });
    await workspace.navigateTo();
    await clickNewChat(page);
    await page.getByText("Model defaults are still loading").waitFor({
      state: "hidden",
      timeout: 30_000,
    });
    await expectComposerVisible(page);
    await selectModel(page, "Five minute stream");

    const prompt = "Stream for delayed authoritative history scroll-away test.";
    const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
    await composer.fill(prompt);
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText(prompt, { exact: true }).first().waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await timelineGate.waitForCreatedAgent();
    await timelineGate.waitForDelayedResponse();
    await expect(page.getByRole("button", { name: /stop|cancel/i }).first()).toBeVisible({
      timeout: 30_000,
    });
    // Reasoning rows collapse when the mock starts its next assistant response. Wait past
    // that transition so their temporary height cannot satisfy the scroll-away setup.
    await awaitAssistantMessage(page, "Now I have a clearer picture.");
    await waitForScrollableChat(page, {
      minScrollableDistance: SCROLL_AWAY_MIN_SCROLLABLE_DISTANCE,
      timeout: 45_000,
    });
    const baseline = await scrollChatAwayFromBottom(page, {
      deltaY: -900,
      minDistanceFromBottom: 300,
    });

    timelineGate.release();
    await timelineGate.waitForForwardedResponse();
    await expectScrollStaysFixed(page, baseline);
  });

  test("keeps tool calls clickable beside the scroll-to-bottom button", async ({ page }) => {
    test.setTimeout(60_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "stream-scroll-button-hit-area-",
      title: "Scroll button hit area",
      model: "ten-second-stream",
      initialPrompt: "Stream enough content to exercise the scroll button hit area.",
    });
    try {
      await agent.client.waitForFinish(agent.agentId, 30_000);
      await openAgentRoute(page, {
        workspaceId: agent.workspaceId,
        agentId: agent.agentId,
      });
      await waitForScrollableChat(page, {
        minScrollableDistance: SCROLL_AWAY_MIN_SCROLLABLE_DISTANCE,
        timeout: 30_000,
      });

      const hitArea = await clickToolCallBesideScrollToBottomButton(page);

      expect(hitArea).toEqual({
        outsideButton: true,
        toolCallReceivesPointer: true,
        withinButtonBand: true,
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("working-indicator transitions to copy-button when stream ends", async ({ page }) => {
    test.setTimeout(60_000);
    const agent = await startRunningMockAgent(page, {
      prefix: "stream-indicator-",
      model: "ten-second-stream",
      prompt: "Stream briefly for indicator transition test.",
    });
    try {
      await awaitAssistantMessage(page);
      await expectInlineWorkingIndicator(page);
      await expectAgentIdle(page, 30_000);
      await scrollAgentChatToBottom(page);
      await expectTurnCopyButton(page);
    } finally {
      await agent.cleanup();
    }
  });

  test("shows elapsed timer on first app-created running turn", async ({ page, withWorkspace }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ prefix: "stream-first-app-turn-timer-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await page.getByText("Model defaults are still loading").waitFor({
      state: "hidden",
      timeout: 30_000,
    });
    const prompt = "Stream briefly for first app-created turn timer test.";
    const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
    await composer.fill(prompt);
    await page.getByRole("button", { name: "Send message" }).click();
    await page.getByText(prompt, { exact: true }).first().waitFor({ state: "visible" });
    await awaitAssistantMessage(page);
    await expectInlineWorkingIndicator(page);
    await page.getByTestId("turn-working-elapsed").waitFor({ state: "visible", timeout: 5_000 });
  });
});

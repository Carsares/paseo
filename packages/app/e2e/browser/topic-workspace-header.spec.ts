import { writeFile } from "node:fs/promises";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, test as base } from "../support/fixtures";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { renameModalInput, renameModalSubmit } from "../support/helpers/rename";
import { seedWorkspace } from "../support/helpers/seed-client";
import { selectWorkspaceInSidebar } from "../support/helpers/sidebar";
import { dragTabIntoExplorer, ensureExplorerSidebar } from "../support/helpers/workspace-tabs";

const title = "Topic workspace with a long title for compact header layout";
const direction = "Measure header layout before changing the workspace controls.";
const mainTitle = "Header review main session";
const mainPrompt = "What should the Main Session check first?";
const specialistRole = "Layout specialist";
const specialistPrompt = "Check the compact header on a narrow viewport.";
const specialistReportText = "Compact header verified across desktop and 320px.";

async function deliverSpecialistFindingReport(specialistId: string, summary: string) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const mcp = new Client({ name: "topic-header-specialist", version: "1" });
  try {
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${getE2EDaemonPort()}/mcp/agents?callerAgentId=${specialistId}`),
      ),
    );
    const response = await mcp.callTool({
      name: "report_to_parent",
      arguments: {
        status: "completed",
        kind: "finding",
        summary,
      },
    });
    expect(response, "report_to_parent").not.toMatchObject({ isError: true });
  } finally {
    await mcp.close().catch(() => undefined);
  }
}

const test = base.extend<{ topic: { workspaceId: string; mainId: string; specialistId: string } }>({
  topic: async ({ projectOwnership }, provide) => {
    void projectOwnership;
    const workspace = await seedWorkspace({
      repoPrefix: "topic-header-",
      title,
      topic: { summary: direction },
    });
    try {
      await workspace.client.renameProject(
        workspace.projectId,
        "Customer integration with a long project name",
      );
      const agentConfig = {
        provider: "mock",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        modeId: "load-test",
        model: "e2e-fast-stream",
      };
      const main = await workspace.client.createAgent({
        ...agentConfig,
        workspaceRole: "main",
        title: mainTitle,
        initialPrompt: mainPrompt,
      });
      await workspace.client.waitForFinish(main.id, 20_000);
      const specialist = await workspace.client.createAgent({
        ...agentConfig,
        title: specialistRole,
        initialPrompt: specialistPrompt,
      });
      await workspace.client.waitForFinish(specialist.id, 20_000);
      await workspace.client.setAgentParent(specialist.id, main.id);
      await workspace.client.setAgentResident(specialist.id, true, { role: specialistRole });
      // Deliver a real structured subagent finding report via the daemon MCP endpoint so Main
      // Control receives a genuine `reportKind: "finding"` item in its timeline and report directory.
      await deliverSpecialistFindingReport(specialist.id, specialistReportText);
      await workspace.client.waitForFinish(main.id, 20_000);
      await provide({
        workspaceId: workspace.workspaceId,
        mainId: main.id,
        specialistId: specialist.id,
      });
    } finally {
      await workspace.cleanup();
    }
  },
});

test.use({ e2eInjectPaseoTools: true });

function visible(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true });
}

function mainStream(page: Page): Locator {
  return visible(page, "agent-chat-scroll").filter({
    has: page.getByText(mainPrompt, { exact: true }),
  });
}

async function openMain(page: Page, topic: { workspaceId: string; mainId: string }) {
  await openAgentRoute(page, { workspaceId: topic.workspaceId, agentId: topic.mainId });
  await expect(visible(page, "workspace-header-title")).toHaveText(title);
  await expect(mainStream(page)).toBeVisible();
  await expect(visible(page, "topic-stream-list")).toHaveCount(0);
  await expect(visible(page, "topic-stream-mode-switch")).toHaveCount(0);
}

async function expectNoRetiredTopicChrome(page: Page) {
  await expect(visible(page, "topic-header-direction-toggle")).toHaveCount(0);
  await expect(visible(page, "topic-header-direction-body")).toHaveCount(0);
  await expect(visible(page, "topic-stream-list")).toHaveCount(0);
  await expect(visible(page, "topic-stream-mode-switch")).toHaveCount(0);
}

async function openSpecialistFromReportsDirectory(page: Page) {
  const directory = visible(page, "subagent-reports-directory");
  if ((await directory.count()) === 0) {
    await visible(page, "workspace-header-menu-trigger").click();
    const reportsItem = visible(page, "workspace-header-subagent-reports");
    await expect(reportsItem).toBeVisible({ timeout: 20_000 });
    await reportsItem.click();
  }
  await expect(directory).toBeVisible();
  const openBtn = directory.locator('[data-testid^="subagent-report-open-"]').first();
  await expect(openBtn).toBeVisible();
  await openBtn.click();
  await expect(
    visible(page, "agent-chat-scroll").getByText(specialistPrompt, { exact: true }),
  ).toBeVisible();
}

async function openCompactTabSwitcher(page: Page): Promise<Locator> {
  await visible(page, "workspace-tab-switcher-trigger").click();
  await expect(visible(page, "workspace-tab-switcher-new-terminal")).toBeVisible();
  return page.getByLabel("Bottom Sheet", { exact: true });
}

async function expectCompactTabSwitcherClosed(page: Page) {
  await expect(visible(page, "workspace-tab-switcher-new-terminal")).toHaveCount(0);
}

async function expectHeaderFits(
  page: Page,
  info: TestInfo,
  options: { desktop: boolean; minimumTitleWidth?: number },
) {
  const { desktop, minimumTitleWidth } = options;
  const header = visible(
    page,
    desktop ? "workspace-screen-header" : "compact-workspace-header",
  ).first();
  const measureRect = (locator: Locator) =>
    locator.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });

  if (desktop) {
    const measure = async () => {
      const tabsRow = visible(page, "workspace-tabs-row").first();
      return {
        viewport: page.viewportSize()!.width,
        title: await measureRect(header.getByTestId("workspace-header-title")),
        menu: await measureRect(header.getByTestId("workspace-header-menu-trigger")),
        explorer: await measureRect(header.getByTestId("workspace-explorer-toggle")),
        header: await measureRect(header),
        tabsRow: (await tabsRow.count()) > 0 ? await measureRect(tabsRow) : null,
        documentWidth: await page.evaluate(() => document.documentElement.scrollWidth),
      };
    };
    await writeFile(
      info.outputPath("header-bounds.json"),
      JSON.stringify(await measure(), null, 2),
    );
    await page.screenshot({ path: info.outputPath("workspace-header.png") });
    await expect(async () => {
      const view = await measure();
      const controls = { title: view.title, menu: view.menu, explorer: view.explorer };
      for (const [name, box] of Object.entries(controls)) {
        expect(box.x, `${name} starts inside the viewport`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${name} ends inside the viewport`).toBeLessThanOrEqual(
          view.viewport + 1,
        );
        expect(box.width, `${name} has visible width`).toBeGreaterThan(0);
      }
      const byPosition = Object.values(controls).sort((a, b) => a.x - b.x);
      for (let index = 1; index < byPosition.length; index++) {
        expect(byPosition[index - 1]!.x + byPosition[index - 1]!.width).toBeLessThanOrEqual(
          byPosition[index]!.x + 1,
        );
      }
      expect(view.documentWidth).toBeLessThanOrEqual(view.viewport);
      // Desktop workspace header (title bar + optional tab strip) must stay <= 2 rows and <= 72px.
      const totalHeaderHeight = view.header.height + (view.tabsRow?.height ?? 0);
      expect(totalHeaderHeight).toBeLessThanOrEqual(72.5);
      // Controls and title must overlap vertically in the same top header row.
      expect(Math.max(...byPosition.map((box) => box.y))).toBeLessThan(
        Math.min(...byPosition.map((box) => box.y + box.height)),
      );
      for (const box of byPosition) {
        const centerY = box.y + box.height / 2;
        expect(centerY).toBeGreaterThanOrEqual(view.header.y);
        expect(centerY).toBeLessThanOrEqual(view.header.y + view.header.height);
      }
    }).toPass({ timeout: 5_000 });
    return;
  }

  const measureCompact = async () => ({
    viewport: page.viewportSize()!.width,
    navigation: await measureRect(header.getByTestId("menu-button")),
    switcher: await measureRect(header.getByTestId("workspace-tab-switcher-trigger")),
    title: await measureRect(header.getByTestId("workspace-header-title")),
    menu: await measureRect(header.getByTestId("workspace-header-menu-trigger")),
    explorer: await measureRect(header.getByTestId("workspace-explorer-toggle")),
    header: await measureRect(header),
    documentWidth: await page.evaluate(() => document.documentElement.scrollWidth),
  });
  await writeFile(
    info.outputPath("header-bounds.json"),
    JSON.stringify(await measureCompact(), null, 2),
  );
  await page.screenshot({ path: info.outputPath("workspace-header.png") });
  // Compact workspace header stays single-row in its default state.
  await expect(header.getByTestId("workspace-header-second-row")).toHaveCount(0);
  const expectGeometry = expect.configure({ soft: minimumTitleWidth === undefined });
  await expectGeometry(async () => {
    const view = await measureCompact();
    const controls = {
      navigation: view.navigation,
      switcher: view.switcher,
      menu: view.menu,
      explorer: view.explorer,
    };
    for (const [name, box] of Object.entries(controls)) {
      expect(box.x, `${name} starts inside the viewport`).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, `${name} ends inside the viewport`).toBeLessThanOrEqual(
        view.viewport + 1,
      );
      expect(box.width, `${name} has visible width`).toBeGreaterThan(0);
    }
    const byPosition = Object.values(controls).sort((a, b) => a.x - b.x);
    for (let index = 1; index < byPosition.length; index++) {
      expect(byPosition[index - 1]!.x + byPosition[index - 1]!.width).toBeLessThanOrEqual(
        byPosition[index]!.x + 1,
      );
    }
    expect(view.documentWidth).toBeLessThanOrEqual(view.viewport);
    if (minimumTitleWidth !== undefined) {
      expect(view.title.width, "title keeps space when a terminal is open").toBeGreaterThanOrEqual(
        minimumTitleWidth,
      );
    }
  }).toPass({ timeout: 5_000 });
}

test("desktop topic keeps header within 72px, opens reports directory on demand, and switches to specialist", async ({
  page,
  topic,
}, info) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await openMain(page, topic);
  await expectNoRetiredTopicChrome(page);
  await expectHeaderFits(page, info, { desktop: true });

  await test.step("report directory stays collapsed by default and opens on demand via menu and tab toggle", async () => {
    const reportsToggle = visible(page, "workspace-subagent-reports-toggle");
    await expect(reportsToggle).toBeVisible({ timeout: 20_000 });
    // Default wide state has no persistent middle sidebar.
    await expect(visible(page, "subagent-reports-rail")).toHaveCount(0);

    // Overflow menu (`⋯`) exposes todos and opens the wide 2-tab reports rail on demand.
    await visible(page, "workspace-header-menu-trigger").click();
    await visible(page, "workspace-header-todos").click();
    const todosPanel = visible(page, "topic-stream-todos-panel");
    await expect(todosPanel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(todosPanel).toHaveCount(0);

    await visible(page, "workspace-header-menu-trigger").click();
    await visible(page, "workspace-header-subagent-reports").click();
    const rail = visible(page, "subagent-reports-rail");
    await expect(rail).toBeVisible();
    await expect(visible(page, "subagent-reports-drawer")).toHaveCount(0);
    await expect(rail.getByTestId("subagent-reports-tab-conclusions")).toBeVisible();
    await expect(rail.getByTestId("subagent-reports-tab-confirmations")).toBeVisible();

    // Tab-row toggle collapses the expanded wide rail back and re-expands on demand.
    await reportsToggle.click();
    await expect(visible(page, "subagent-reports-rail")).toHaveCount(0);
    await reportsToggle.click();
    await expect(visible(page, "subagent-reports-rail")).toBeVisible();
    await reportsToggle.click();
    await expect(visible(page, "subagent-reports-rail")).toHaveCount(0);
  });

  await test.step("switch between the main linear stream and specialist conversation", async () => {
    await openSpecialistFromReportsDirectory(page);
    await expect(visible(page, "composer-parent-agent-pill")).toBeVisible();
    await visible(page, "composer-parent-agent-pill").click();
    await expect(mainStream(page)).toBeVisible();
    await expectNoRetiredTopicChrome(page);
  });

  await test.step("open a new conversation draft from the tab bar plus button", async () => {
    await visible(page, "workspace-new-tab-button").first().click();
    await visible(page, "workspace-new-tab-menu-agent").click();
    await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable();
    await visible(page, `workspace-tab-agent_${topic.mainId}`).click({
      position: { x: 12, y: 13 },
    });
    await expect(mainStream(page)).toBeVisible();
  });
});

test("topic split panes keep shared header, switch to specialist pane, and handle maximize/restore", async ({
  page,
  topic,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
  await openMain(page, topic);
  await openSpecialistFromReportsDirectory(page);
  await runWorkspaceActionFromCommandCenter(page, "Split pane right");
  await expect(visible(page, "workspace-split-resize-handle")).toHaveCount(1);
  const mainPane = visible(page, "workspace-pane-main");
  const specialistTabId = `workspace-tab-agent_${topic.specialistId}`;
  await mainPane.getByTestId(specialistTabId).click({ position: { x: 12, y: 13 } });
  await page.keyboard.press("Meta+Alt+Shift+ArrowRight");
  const visibleSidePane = page
    .locator('[data-testid^="workspace-pane-"]:not([data-testid="workspace-pane-main"])')
    .filter({ visible: true });
  await expect(visibleSidePane.getByText(specialistPrompt, { exact: true })).toBeVisible();
  const specialistPaneId = await visibleSidePane.getAttribute("data-testid");
  if (!specialistPaneId) throw new Error("The specialist split pane has no test ID");
  const sidePane = page.getByTestId(specialistPaneId);
  const specialistMessage = sidePane.getByText(specialistPrompt, { exact: true });
  const mainPaneStream = mainPane.getByText(mainPrompt, { exact: true });

  await expect(visible(page, "workspace-header-title")).toHaveCount(1);
  await expect(mainPaneStream).toBeVisible();
  await expect(specialistMessage).toBeVisible();

  const splitHandle = visible(page, "workspace-split-resize-handle");

  await test.step("maximize and restore the specialist split pane", async () => {
    await sidePane.getByTestId("workspace-maximize-pane").click();
    await expect(splitHandle).toHaveCount(0);
    await expect(mainPaneStream).toBeHidden();
    await expect(specialistMessage).toBeVisible();

    await sidePane.getByTestId("workspace-restore-pane").click();
    await expect(splitHandle).toHaveCount(1);
    await expect(mainPaneStream).toBeVisible();
    await expect(specialistMessage).toBeVisible();
  });

  await test.step("maximize and restore the main split pane", async () => {
    await mainPane.getByTestId("workspace-maximize-pane").click();
    await expect(splitHandle).toHaveCount(0);
    await expect(specialistMessage).toBeHidden();

    await mainPane.getByTestId("workspace-restore-pane").click();
    await expect(splitHandle).toHaveCount(1);
    await expect(mainPaneStream).toBeVisible();
    await expect(specialistMessage).toBeVisible();
  });
});

async function dragTabFromExplorerToMain(
  page: Page,
  explorer: Locator,
  tabId: string,
  destinationTabId: string,
) {
  const source = explorer.getByTestId(`workspace-tab-${tabId}`);
  const destination = visible(page, "workspace-pane-main").getByTestId(
    `workspace-tab-${destinationTabId}`,
  );
  const sourceBox = await source.boundingBox();
  const destinationBox = await destination.boundingBox();
  if (!sourceBox || !destinationBox) {
    throw new Error("Returning a tab from Explorer requires visible source and destination tabs");
  }
  const start = { x: sourceBox.x + 12, y: sourceBox.y + sourceBox.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - 12, start.y + 4);
  await page.mouse.move(destinationBox.x + 12, destinationBox.y + destinationBox.height / 2, {
    steps: 20,
  });
  await page.mouse.up();
}

test("topic navigation brings sessions back from the Explorer dock", async ({ page, topic }) => {
  await page.setViewportSize({ width: 1900, height: 900 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
  await openMain(page, topic);
  await openSpecialistFromReportsDirectory(page);
  // Splitting exposes the draggable rails without moving either session out of the main pane.
  await runWorkspaceActionFromCommandCenter(page, "Split pane right");
  await expect(visible(page, "workspace-split-resize-handle")).toHaveCount(1);
  const explorer = await ensureExplorerSidebar(page);
  const mainPane = visible(page, "workspace-pane-main");
  const mainPaneStream = mainPane.getByText(mainPrompt, { exact: true });
  const specialistMessage = mainPane.getByText(specialistPrompt, { exact: true });
  const mainTabId = `agent_${topic.mainId}`;
  const specialistTabId = `agent_${topic.specialistId}`;

  await test.step("return to the Main Session parked in Explorer", async () => {
    await expect(mainPane.getByTestId(`workspace-tab-${mainTabId}`)).toBeVisible();
    await dragTabIntoExplorer(page, mainTabId);
    const dockedTab = explorer.getByTestId(`workspace-tab-${mainTabId}`);
    await expect(dockedTab).toBeVisible();
    await expect(mainPane.getByTestId(`workspace-tab-${mainTabId}`)).toHaveCount(0);

    // Park Explorer on Files so returning via composer-parent-agent-pill must genuinely reveal Main.
    await explorer.getByTestId("workspace-tab-files").click({ position: { x: 12, y: 13 } });
    await mainPane.getByTestId(`workspace-tab-${specialistTabId}`).click({
      position: { x: 12, y: 13 },
    });
    await expect(specialistMessage).toBeVisible();
    await visible(page, "composer-parent-agent-pill").click();
    await expect(dockedTab).toHaveAttribute("aria-selected", "true");
    await expect(
      explorer.getByTestId("agent-chat-scroll").getByText(mainPrompt, { exact: true }),
    ).toBeVisible();

    // Drag the Main Session tab back from Explorer into the main pane.
    await dragTabFromExplorerToMain(page, explorer, mainTabId, specialistTabId);
    await expect(mainPane.getByTestId(`workspace-tab-${mainTabId}`)).toBeVisible();
    await expect(mainPaneStream).toBeVisible();
    await expect(dockedTab).toHaveCount(0);
  });

  await test.step("bring the docked specialist back from Explorer via the reports directory", async () => {
    await expect(mainPane.getByTestId(`workspace-tab-${specialistTabId}`)).toBeVisible();
    await dragTabIntoExplorer(page, specialistTabId);
    const dockedTab = explorer.getByTestId(`workspace-tab-${specialistTabId}`);
    await expect(dockedTab).toBeVisible();
    await expect(mainPane.getByTestId(`workspace-tab-${specialistTabId}`)).toHaveCount(0);
    await expect(mainPaneStream).toBeVisible();

    await explorer.getByTestId("workspace-tab-files").click({ position: { x: 12, y: 13 } });
    await openSpecialistFromReportsDirectory(page);
    await expect(dockedTab).toHaveAttribute("aria-selected", "true");
    await expect(
      explorer.getByTestId("agent-chat-scroll").getByText(specialistPrompt, { exact: true }),
    ).toBeVisible();

    await dragTabFromExplorerToMain(page, explorer, specialistTabId, mainTabId);
    await expect(mainPane.getByTestId(`workspace-tab-${specialistTabId}`)).toBeVisible();
    await expect(specialistMessage).toBeVisible();
    await expect(dockedTab).toHaveCount(0);
  });
});

test("compact topic keeps the header within 320 px and opens its switcher and reports drawer", async ({
  page,
  topic,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMain(page, topic);
  await openSpecialistFromReportsDirectory(page);
  await visible(page, `workspace-tab-agent_${topic.mainId}`).click({ position: { x: 12, y: 13 } });
  await expect(mainStream(page)).toBeVisible();

  await page.setViewportSize({ width: 320, height: 844 });
  await expect(visible(page, "compact-workspace-header")).toBeVisible();
  await expectNoRetiredTopicChrome(page);
  await expectHeaderFits(page, info, { desktop: false });

  await test.step("open reports drawer from the compact overflow menu", async () => {
    await visible(page, "workspace-header-menu-trigger").click();
    await visible(page, "workspace-header-subagent-reports").click();
    const drawer = visible(page, "subagent-reports-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId("subagent-reports-tab-conclusions")).toBeVisible();
    await drawer.getByTestId("subagent-reports-drawer-close").click();
    await expect(drawer).toHaveCount(0);
  });

  await test.step("switch between Main and specialist through the compact tab switcher", async () => {
    const switcher = await openCompactTabSwitcher(page);
    await page.screenshot({ path: info.outputPath("compact-team-sheet.png") });
    await switcher.getByText(specialistRole, { exact: true }).click();
    await expect(
      visible(page, "agent-chat-scroll").getByText(specialistPrompt, { exact: true }),
    ).toBeVisible();

    const switcherAgain = await openCompactTabSwitcher(page);
    await switcherAgain.getByText(mainTitle, { exact: true }).click();
    await expect(mainStream(page)).toBeVisible();
  });

  await test.step("switch workspaces through the compact navigation menu", async () => {
    const otherTitle = "Second topic for compact workspace navigation";
    const otherWorkspace = await seedWorkspace({
      repoPrefix: "topic-header-switch-target-",
      title: otherTitle,
      topic: { summary: "Review navigation between topic workspaces." },
    });
    try {
      const navigation = visible(page, "compact-workspace-header").getByTestId("menu-button");
      await navigation.click();
      await selectWorkspaceInSidebar(page, otherWorkspace.workspaceId);
      await expect(visible(page, "workspace-header-title")).toHaveText(otherTitle);
      await navigation.click();
      await selectWorkspaceInSidebar(page, topic.workspaceId);
      await expect(visible(page, "workspace-header-title")).toHaveText(title);
      await expect(mainStream(page)).toBeVisible();
    } finally {
      await otherWorkspace.cleanup();
    }
  });
});

test("compact topic leaves room for its title and keeps an open terminal reachable", async ({
  context,
  page,
  topic,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMain(page, topic);
  await runWorkspaceActionFromCommandCenter(page, "New terminal");
  const terminalSurface = visible(page, "terminal-surface");
  await expect(terminalSurface).toBeVisible();
  const terminalTab = page
    .locator('[data-testid^="workspace-tab-terminal_"]')
    .filter({ visible: true });
  await expect(terminalTab).toHaveCount(1);
  const terminalTabId = await terminalTab.getAttribute("data-testid");
  if (!terminalTabId) throw new Error("The terminal tab has no test ID");
  const terminalKey = terminalTabId.replace("workspace-tab-", "");

  await page.setViewportSize({ width: 320, height: 844 });
  const initialSwitcher = await openCompactTabSwitcher(page);
  await initialSwitcher.getByText(mainTitle, { exact: true }).click();
  await expectCompactTabSwitcherClosed(page);
  await expect(mainStream(page)).toBeVisible();
  await expect(terminalSurface).toHaveCount(0);
  await expectNoRetiredTopicChrome(page);
  await expectHeaderFits(page, info, { desktop: false, minimumTitleWidth: 50 });

  // Terminal remains reachable from the compact tab switcher and returns cleanly to Main.
  const switcherWithTerminal = await openCompactTabSwitcher(page);
  const actionId = `workspace-tab-menu-${terminalKey}`;
  const terminalActions = switcherWithTerminal.getByTestId(`${actionId}-trigger`);
  await expect(terminalActions).toBeVisible();
  await terminalActions
    .locator('xpath=ancestor::div[.//div[@tabindex="0"]][1]//div[@tabindex="0"]')
    .first()
    .click();
  await expectCompactTabSwitcherClosed(page);
  await expect(terminalSurface).toBeVisible();

  const returnSwitcher = await openCompactTabSwitcher(page);
  await returnSwitcher.getByText(mainTitle, { exact: true }).click();
  await expectCompactTabSwitcherClosed(page);
  await expect(mainStream(page)).toBeVisible();
  await expect(terminalSurface).toHaveCount(0);

  const terminalId = terminalKey.replace(/^terminal_/, "");
  const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await test.step("copy and rename the background terminal from its own menu", async () => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const copySwitcher = await openCompactTabSwitcher(page);
    await copySwitcher.getByTestId(`${actionId}-trigger`).click();
    await expect(terminalSurface).toHaveCount(0);
    await visible(page, `${actionId}-copy-terminal-id`).click();
    await expect.poll(readClipboard).toBe(terminalId);
    await expect(visible(page, `${actionId}-copy-terminal-id`)).toHaveCount(0);
    await expect(mainStream(page)).toBeVisible();
    await expect(terminalSurface).toHaveCount(0);

    // Outer tab switcher stays open after menu actions; open the terminal menu again to rename.
    const renameTrigger = visible(page, `${actionId}-trigger`);
    if ((await renameTrigger.count()) === 0) {
      await openCompactTabSwitcher(page);
    }
    await visible(page, `${actionId}-trigger`).click();
    await expect(terminalSurface).toHaveCount(0);
    await visible(page, `${actionId}-rename`).click();
    const renameModal = `workspace-tab-rename-modal-terminal-${terminalId}`;
    const terminalTitle = "Background terminal for header review";
    await renameModalInput(page, renameModal).fill(terminalTitle);
    await renameModalSubmit(page, renameModal).click();
    await expect(renameModalInput(page, renameModal)).toHaveCount(0);
    await expect(mainStream(page)).toBeVisible();
    await expect(terminalSurface).toHaveCount(0);

    if ((await visible(page, "workspace-tab-switcher-new-terminal").count()) === 0) {
      await openCompactTabSwitcher(page);
    }
    await expect(
      page.getByLabel("Bottom Sheet", { exact: true }).getByText(terminalTitle, { exact: true }),
    ).toBeVisible();
  });

  await test.step("close the background terminal while staying on Main", async () => {
    await visible(page, `${actionId}-trigger`).click();
    await expect(terminalSurface).toHaveCount(0);
    const closeTerminal = visible(page, `${actionId}-close`);
    await expect(closeTerminal).toBeVisible();
    const confirmation = page.waitForEvent("dialog", { timeout: 10_000 }).then(async (dialog) => {
      const message = dialog.message();
      await dialog.accept();
      return message;
    });
    const [message] = await Promise.all([confirmation, closeTerminal.click()]);
    expect(message).toContain("Close terminal?");
    await expect(mainStream(page)).toBeVisible();
    await expect(terminalSurface).toHaveCount(0);

    if ((await visible(page, "workspace-tab-switcher-new-terminal").count()) === 0) {
      await openCompactTabSwitcher(page);
    }
    await expect(visible(page, `${actionId}-trigger`)).toHaveCount(0);
  });
});

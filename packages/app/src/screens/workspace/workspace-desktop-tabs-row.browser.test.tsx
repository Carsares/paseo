import React, { act, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/contexts/toast-context";
import { PortalProvider } from "@gorhom/portal";
import { KeyboardActionDispatcherProvider } from "@/keyboard/keyboard-action-dispatcher-context";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { NewTabLauncherProvider } from "@/workspace-tabs/launcher";
import { buildDeterministicWorkspaceTabId } from "@/workspace-tabs/identity";
import { i18n } from "@/i18n/i18next";
import { page, userEvent } from "vitest/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { View } from "react-native";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { AdaptiveWorkspaceChrome } from "./adaptive-workspace-chrome";
import { ExplorerFrame } from "./explorer-sidebar/frame";
import { WorkspaceDesktopTabsRow } from "./workspace-desktop-tabs-row";
import type { WorkspaceTabDescriptor } from "./workspace-tabs-types";

vi.mock("@/constants/layout", async (importOriginal) => {
  const { useWindowDimensions } = await import("react-native");
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () =>
      actual.isCompactBreakpoint(useWindowDimensions().width < 600 ? "sm" : "md"),
  };
});

void i18n;
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

let container: HTMLDivElement;
let root: Root;
const noop = () => {};
const overflowingColumn = { width: 350 };
const workspaceRowStyle = { flexDirection: "row", width: 600, height: 200 } as const;
const centerStyle = { flex: 1, minWidth: 0 };
const explorerStyle = { flex: 1 };
const compactHeader = <div data-testid="compact-header">Compact</div>;
const emptyTabs: never[] = [];
const removeTab = (tabs: WorkspaceTabDescriptor[], tabId: string) =>
  tabs.filter((tab) => tab.tabId !== tabId);

const launcher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: true,
  launch: noop,
};
let viewport: { width: number; height: number };

beforeEach(() => {
  viewport = { width: window.innerWidth, height: window.innerHeight };
  ensurePanelsRegistered();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  await page.viewport(viewport.width, viewport.height);
});

it("keeps the desktop rail as Explorer narrows the column and uses compact chrome below 600px", async () => {
  const queryClient = new QueryClient();
  await page.viewport(600, 700);
  function Workspace() {
    const [explorerOpen, setExplorerOpen] = useState(false);
    const toggleDock = useCallback(() => setExplorerOpen((open) => !open), []);
    return (
      <>
        <button onClick={toggleDock} type="button">
          Toggle Explorer
        </button>
        <View style={workspaceRowStyle}>
          <View testID="workspace-center" style={centerStyle}>
            <AdaptiveWorkspaceChrome compactHeader={compactHeader}>
              <WorkspaceDesktopTabsRow
                paneId="main"
                focusModeEnabled={false}
                onExitFocusMode={noop}
                normalizedServerId="host"
                normalizedWorkspaceId="workspace"
                tabs={emptyTabs}
                setHoveredCloseTabKey={noop}
                onNavigateTab={noop}
                onCloseTab={noop}
                onCopyResumeCommand={noop}
                onCopyAgentId={noop}
                onCopyTerminalId={noop}
                onCopyFilePath={noop}
                onReloadAgent={noop}
                onRenameTab={noop}
                onCloseTabsToLeft={noop}
                onCloseTabsToRight={noop}
                onCloseOtherTabs={noop}
                onCreateNewTab={noop}
                onReorderTabs={noop}
              />
            </AdaptiveWorkspaceChrome>
          </View>
          <ExplorerFrame
            presentation="dock"
            isWorkspaceActive
            isOpen={explorerOpen}
            persistenceKey="desktop-tab-test"
          >
            <View testID="workspace-explorer" style={explorerStyle} />
          </ExplorerFrame>
        </View>
      </>
    );
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <KeyboardActionDispatcherProvider>
          <NewTabLauncherProvider value={launcher}>
            <MobilePanelsProvider>
              <Workspace />
            </MobilePanelsProvider>
          </NewTabLauncherProvider>
        </KeyboardActionDispatcherProvider>
      </QueryClientProvider>,
    ),
  );
  const rail = page.getByTestId("workspace-tabs-row");
  const centerWidth = () =>
    page.getByTestId("workspace-center").element().getBoundingClientRect().width;
  const toggleExplorer = () =>
    act(async () => page.getByRole("button", { name: "Toggle Explorer" }).click());
  await expect.element(rail).toBeVisible();
  const desktopRail = rail.element();
  await expect.poll(centerWidth).toBe(600);
  await toggleExplorer();
  await expect.element(page.getByTestId("workspace-explorer")).toBeVisible();
  await expect.poll(centerWidth).toBeLessThan(500);
  expect(rail.element()).toBe(desktopRail);
  await toggleExplorer();
  await expect.poll(centerWidth).toBe(600);
  expect(rail.element()).toBe(desktopRail);
  await act(async () => page.viewport(599, 700));
  await expect.element(page.getByTestId("compact-header")).toBeVisible();
  await expect.element(page.getByTestId("workspace-tabs-row")).not.toBeInTheDocument();
});

it("keeps tabs at least 120px wide, reveals selection, and offers quick close from the count", async () => {
  await page.viewport(1000, 700);
  const queryClient = new QueryClient();
  const choices: WorkspaceTabDescriptor[] = Array.from({ length: 5 }, (_, index) => {
    const target = { kind: "file", path: `/repo/long-file-name-${index}.ts` } as const;
    const tabId = buildDeterministicWorkspaceTabId(target);
    return { key: tabId, tabId, target, kind: target.kind };
  });
  function Harness() {
    const [tabs, setTabs] = useState(choices);
    const [active, setActive] = useState(choices[0].tabId);
    const activateLast = useCallback(() => setActive(choices[4].tabId), []);
    const closeTab = useCallback(
      (tabId: string) => setTabs((current) => removeTab(current, tabId)),
      [],
    );
    return (
      <div style={overflowingColumn}>
        <WorkspaceDesktopTabsRow
          paneId="main"
          focusModeEnabled={false}
          onExitFocusMode={noop}
          isFocused
          normalizedServerId="host"
          normalizedWorkspaceId="workspace"
          tabs={tabs.map((tab) => ({
            tab,
            isActive: tab.tabId === active,
            isCloseHovered: false,
            isClosingTab: false,
          }))}
          setHoveredCloseTabKey={noop}
          onNavigateTab={setActive}
          onCloseTab={closeTab}
          onCopyResumeCommand={noop}
          onCopyAgentId={noop}
          onCopyTerminalId={noop}
          onCopyFilePath={noop}
          onReloadAgent={noop}
          onRenameTab={noop}
          onCloseTabsToLeft={noop}
          onCloseTabsToRight={noop}
          onCloseOtherTabs={noop}
          onCreateNewTab={noop}
          onReorderTabs={noop}
        />
        <button type="button" onClick={activateLast}>
          Activate last tab
        </button>
      </div>
    );
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <PortalProvider>
            <KeyboardActionDispatcherProvider>
              <NewTabLauncherProvider value={launcher}>
                <Harness />
              </NewTabLauncherProvider>
            </KeyboardActionDispatcherProvider>
          </PortalProvider>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  );
  const first = page.getByTestId(`workspace-tab-${choices[0].tabId}`);
  const last = page.getByTestId(`workspace-tab-${choices[4].tabId}`);
  await expect.element(first).toBeVisible();
  expect(first.element().getBoundingClientRect().width).toBeGreaterThanOrEqual(120);
  await act(async () => page.getByRole("button", { name: "Activate last tab" }).click());
  await expect
    .poll(() => {
      const scroll = page.getByTestId("workspace-tabs-scroll").element().getBoundingClientRect();
      const chip = last.element().getBoundingClientRect();
      return chip.left >= scroll.left - 1 && chip.right <= scroll.right + 1;
    })
    .toBe(true);
  await act(async () => last.click({ button: "right" }));
  await expect
    .element(
      page.getByTestId(`workspace-tab-context-${choices[4].tabId}-close-completed-subagents`),
    )
    .toBeVisible();
  await act(async () => userEvent.keyboard("{Escape}"));
  const all = page.getByTestId("workspace-all-tabs-trigger");
  await expect.element(all).toHaveTextContent("5");
  await act(async () => all.click());
  await expect
    .element(page.getByTestId("workspace-tab-switcher-close-completed-subagents"))
    .toBeVisible();
  await act(async () =>
    page.getByTestId(`workspace-tab-switcher-close-${choices[0].tabId}`).click(),
  );
  await expect.element(all).toHaveTextContent("4");
  await expect.element(first).not.toBeInTheDocument();
});

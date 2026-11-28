import React, { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { useStableEvent } from "@/hooks/use-stable-event";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import type { StreamItem } from "@/types/stream";
import { DisclosureRow } from "../disclosure";
import { buildAgentStreamRenderModel, withVisibleStreamHistory } from "../model";
import { createStreamPresentation } from "../presentation";
import type { StreamViewportHandle } from "../strategy";
import { createWebStreamStrategy } from "../strategy-web";
import { MainHistoryFoldControl } from "./control";
import { useMainHistoryFold } from "./use-history-fold";

void i18n;

const host = document.createElement("div");
host.style.cssText = "display:flex;flex-direction:column;width:500px;height:340px";
const epoch = "browser-fold-epoch";
const source: StreamItem[] = Array.from({ length: 12 }, (_, index) => ({
  kind: "user_message",
  id: `fold-row-${index}`,
  text: `Main prompt ${index}`,
  timestamp: new Date(1760000000000 + index * 1000),
  timelineCursor: { epoch, seq: index + 1 },
}));
const presentation = createStreamPresentation()({
  tail: source,
  head: [],
  transform: undefined,
  display: "full",
  expandedTurnHostIds: new Set(),
  isTurnActive: false,
});
const viewport = { platform: "web", isMobileBreakpoint: true } as const;
const base = buildAgentStreamRenderModel({
  ...viewport,
  tail: presentation.tail,
  head: presentation.head,
  activeTurnStartedAt: null,
  isTurnActive: false,
});
const renderStrategy = createWebStreamStrategy(viewport);

function BrowserTimeline({ enabled, pending }: { enabled: boolean; pending: boolean }) {
  const viewportRef = useRef<StreamViewportHandle | null>(null);
  const { control, replacements, revealMessage, toggle, visibleHistory } = useMainHistoryFold({
    enabled,
    source,
    history: base.history,
    presentation,
    serverId: "fold-test-host",
    agentId: "fold-test-agent",
    epoch,
    turn: { isActive: false, isCancelling: false, startedAt: null, turnId: null },
    hasPendingPermission: pending,
    onCollapse() {},
  });
  const { segments, boundary } = withVisibleStreamHistory(base, visibleHistory, viewport);
  const locateFirstMessage = useStableEvent(() => revealMessage("fold-row-0"));
  function renderRow(item: StreamItem) {
    return (
      <DisclosureRow rowId={item.id} viewportRef={viewportRef}>
        {control?.rowId === item.id ? (
          <MainHistoryFoldControl
            count={control.count}
            collapsed={control.collapsed}
            onToggle={toggle}
          />
        ) : null}
        {item.kind === "user_message" ? <p>{item.text}</p> : null}
      </DisclosureRow>
    );
  }
  return (
    <>
      <button type="button" onClick={locateFirstMessage}>
        Locate first message
      </button>
      {renderStrategy.render({
        agentId: "fold-test-agent",
        segments,
        boundary,
        readingRowReplacements: replacements,
        renderers: {
          renderHistoryVirtualizedRow: renderRow,
          renderHistoryMountedRow: renderRow,
          renderLiveHeadRow: renderRow,
          renderLiveAuxiliary: () => null,
        },
        listEmptyComponent: null,
        viewportRef,
        routeBottomAnchorRequest: null,
        isAuthoritativeHistoryReady: true,
        onNearBottomChange: () => {},
        onNearHistoryStart: async () => false,
        isLoadingOlderHistory: false,
        hasOlderHistory: false,
        olderHistoryProgressKey: null,
        scrollEnabled: true,
        listStyle: null,
        baseListContentContainerStyle: null,
        forwardListContentContainerStyle: null,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
      })}
    </>
  );
}

let root: ReturnType<typeof createRoot> | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
});

it("uses the real scroll list to collapse, reopen for a message, and expose history if approval arrives", async () => {
  document.body.appendChild(host);
  root = createRoot(host);
  const render = (enabled: boolean, pending: boolean) =>
    act(() => root?.render(<BrowserTimeline enabled={enabled} pending={pending} />));
  const control = page.getByTestId("main-history-fold");
  const firstMessage = page.getByText("Main prompt 0", { exact: true });

  render(false, false);
  await expect.element(firstMessage).toBeInTheDocument();
  await expect.element(control).not.toBeInTheDocument();

  render(true, false);
  await expect.element(control).toHaveTextContent("Collapse earlier items (6)");
  await control.click();
  await expect.element(firstMessage).not.toBeInTheDocument();
  await expect.element(control).toHaveTextContent("6 earlier items collapsed");
  await control.click();
  await expect.element(firstMessage).toBeInTheDocument();

  await control.click();
  await page.getByRole("button", { name: "Locate first message" }).click();
  await expect.element(firstMessage).toBeInTheDocument();

  await control.click();
  render(true, true);
  await expect.element(firstMessage).toBeInTheDocument();
  await expect.element(control).not.toBeInTheDocument();
});

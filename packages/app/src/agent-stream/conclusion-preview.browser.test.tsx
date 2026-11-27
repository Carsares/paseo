import { QueryClientProvider } from "@tanstack/react-query";
import { within } from "@testing-library/dom";
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { AssistantMessageExpansionContext } from "@/components/assistant-message-expansion/expansion-context";
import { createAssistantMessageExpansion } from "@/components/assistant-message-expansion/expansion";
import { AssistantMessage } from "@/components/message";
import { UserMessageExpansionContext } from "@/components/user-message/expansion-context";
import { createUserMessageExpansion } from "@/components/user-message/expansion";
import {
  FindUserMessageExpansionContext,
  type FindUserMessageExpansion,
} from "@/components/user-message/quote-expansion-context";
import { ToastProvider } from "@/contexts/toast-context";
import { queryClient } from "@/data/query-client";
import { i18n } from "@/i18n/i18next";
import { createFindViewport } from "./chat-find/viewport.web";
import { CONCLUSION_PREVIEW_HEIGHT } from "./conclusion-preview";
import { DisclosureRow } from "./disclosure";
import type { StreamViewportHandle } from "./strategy";

const short = "## Result\n\nShort answer.";
const long =
  Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the answer.\n\n`).join("") +
  "A **needle** beyond the fade.";

it("keeps short Markdown open, remembers long expansion, and reveals a Web Find hit past the fade", async () => {
  await i18n.changeLanguage("en");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const highlightName = "conclusion-preview-find";
  onTestFinished(() => {
    act(() => root.unmount());
    CSS.highlights.delete(highlightName);
    container.remove();
  });

  const holdRow = vi.fn<StreamViewportHandle["holdRow"]>((_row, apply) => apply());
  const viewportRef = { current: { holdRow, scrollToBottom() {}, prepareForViewportChange() {} } };
  const assistantExpansion = createAssistantMessageExpansion();
  const messageExpansion = createUserMessageExpansion();
  let setFindExpansion: (next: FindUserMessageExpansion | null) => void = () => {};
  function Harness({ mountLong }: { mountLong: boolean }) {
    const [find, setFind] = useState<FindUserMessageExpansion | null>(null);
    const disclosureViewportRef = useRef(viewportRef.current);
    setFindExpansion = setFind;
    return (
      <AssistantMessageExpansionContext.Provider value={assistantExpansion}>
        <UserMessageExpansionContext.Provider value={messageExpansion}>
          <FindUserMessageExpansionContext.Provider value={find}>
            <div data-message-id="short" data-history-row-id="short">
              <AssistantMessage
                itemId="short"
                occurrenceKey="short"
                message={short}
                timestamp={0}
                phase="complete"
                conclusionPreview
              />
            </div>
            {mountLong ? (
              <div data-message-id="long" data-history-row-id="long">
                <DisclosureRow rowId="long" viewportRef={disclosureViewportRef}>
                  <AssistantMessage
                    itemId="long"
                    occurrenceKey="long"
                    message={long}
                    timestamp={0}
                    phase="complete"
                    conclusionPreview
                  />
                </DisclosureRow>
              </div>
            ) : null}
          </FindUserMessageExpansionContext.Provider>
        </UserMessageExpansionContext.Provider>
      </AssistantMessageExpansionContext.Provider>
    );
  }
  const render = (mountLong = true) =>
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <Harness mountLong={mountLong} />
          </ToastProvider>
        </QueryClientProvider>,
      ),
    );
  render();
  const shortView = within(container.querySelector<HTMLElement>('[data-history-row-id="short"]')!);
  const longView = () =>
    within(container.querySelector<HTMLElement>('[data-history-row-id="long"]')!);
  const height = () => longView().getByTestId("conclusion-preview").getBoundingClientRect().height;
  const toggle = () => longView().getByTestId("conclusion-preview-toggle");
  const click = () => act(() => toggle().click());
  await expect.poll(() => shortView.queryByRole("heading")?.textContent).toBe("Result");
  expect(shortView.queryByTestId("conclusion-preview-toggle")).toBeNull();
  await expect.poll(() => height()).toBe(CONCLUSION_PREVIEW_HEIGHT);
  await expect.poll(() => toggle().textContent).toBe("Expand full text");
  click();
  expect(height()).toBeGreaterThan(CONCLUSION_PREVIEW_HEIGHT);
  render(false);
  render();
  await expect.poll(() => toggle().textContent).toBe("Show less");
  click();
  expect(height()).toBe(CONCLUSION_PREVIEW_HEIGHT);
  expect(holdRow.mock.calls.map(([row, , edge]) => [row, edge])).toEqual([
    ["long", "top"],
    ["long", "bottom"],
  ]);

  const find = createFindViewport({
    getBindings: () => ({
      viewportRef,
      visibleMessageIds: new Set(["long"]),
      revealLoadedMessage: () => false,
    }),
    getRoot: () => container,
    highlightName,
    setUserMessageExpansion: (value) => act(() => setFindExpansion(value)),
  });
  expect(await find.reveal("long", "needle", 0, new AbortController().signal)).toEqual({
    occurrence: 0,
    count: 1,
  });
  expect(height()).toBeGreaterThan(CONCLUSION_PREVIEW_HEIGHT);
  const ranges = Array.from(CSS.highlights.get(highlightName) ?? []);
  expect(ranges.map((range) => range.toString())).toEqual(["needle"]);
  find.clear();
  expect(height()).toBe(CONCLUSION_PREVIEW_HEIGHT);
});

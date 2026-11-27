/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { createInstance } from "i18next";
import React, { type ComponentProps } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composePromptTextWithQuotes, createQuoteAttachment } from "@/attachments/quote";
import { en } from "@/i18n/resources/en";
import { zhCN } from "@/i18n/resources/zh-CN";
import { ComposerQuoteCardList } from "./quote-card";

beforeEach(() => vi.stubGlobal("React", React));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function renderQuotes(props: ComponentProps<typeof ComposerQuoteCardList>, locale = "en") {
  const i18n = createInstance();
  await i18n.init({
    lng: locale,
    resources: { en: { translation: en }, "zh-CN": { translation: zhCN } },
  });
  return render(
    <I18nextProvider i18n={i18n}>
      <ComposerQuoteCardList {...props} />
    </I18nextProvider>,
  );
}

it.each([
  { locale: "en", titles: ["Quote 1", "Quote 2"] },
  { locale: "zh-CN", titles: ["引用 1", "引用 2"] },
])("numbers quote cards in display order in $locale", async ({ locale, titles }) => {
  const view = await renderQuotes(
    {
      quotes: [
        { id: "first", text: "First quote", attachmentIndex: 1 },
        { id: "second", text: "Second quote", attachmentIndex: 3 },
      ],
      onRemove: vi.fn(),
    },
    locale,
  );

  const cards = within(view.getByTestId("composer-quote-card-list")).getAllByTestId(
    "composer-quote-card",
  );
  expect(cards).toHaveLength(2);
  for (const [index, title] of titles.entries()) {
    expect(within(cards[index]).getByText(title)).toBeTruthy();
  }
});

it("folds a multiline title and a Chinese excerpt into a single row", async () => {
  const view = await renderQuotes({
    quotes: [
      { id: "multi", label: "评审员\n审阅", text: "第一行\n第二行\n第三行", attachmentIndex: 0 },
    ],
    onRemove: vi.fn(),
  });
  const row = within(view.getByTestId("composer-quote-card"));
  expect(row.getByText("评审员 审阅").textContent).toBe("评审员 审阅");
  expect(row.getByText("第一行 第二行 第三行").textContent).toBe("第一行 第二行 第三行");
  expect(row.getByTestId("composer-quote-card-remove").getAttribute("aria-label")).toBe(
    "Remove quote 1",
  );
  expect(row.queryByRole("button", { name: "Show more" })).toBeNull();
});

it("keeps the reply action title on the card and the original sourced text in the prompt", async () => {
  const quote = createQuoteAttachment({
    id: "selected",
    label: "Quote selection",
    sourceMessageId: "reply-3",
    sourceTitle: "Reviewer",
    text: "First line\n\n  Original indentation\n> Final line",
  });
  const view = await renderQuotes({
    quotes: [{ ...quote, attachmentIndex: 0 }],
    onRemove: vi.fn(),
  });
  const card = within(view.getByTestId("composer-quote-card"));
  expect(card.getByText("Quote selection").textContent).toBe("Quote selection");
  expect(card.getByText("First line Original indentation > Final line").textContent).toBe(
    "First line Original indentation > Final line",
  );
  expect(composePromptTextWithQuotes("", [quote])).toBe(
    '> Quoted source (context only): {"sourceMessageId":"reply-3","sourceTitle":"Reviewer"}\n>\n> First line\n>\n>   Original indentation\n> > Final line',
  );
});

it("removes a quote by its index in the full attachment list", async () => {
  const onRemove = vi.fn();
  const view = await renderQuotes({
    quotes: [
      { id: "first", text: "First quote", attachmentIndex: 0 },
      { id: "second", text: "Second quote", attachmentIndex: 2 },
    ],
    onRemove,
  });

  fireEvent.click(view.getByRole("button", { name: "Remove quote 2" }));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith(2);
});

it("titles a card with its label and falls back to the numbered title without one", async () => {
  const view = await renderQuotes({
    quotes: [
      { id: "labeled", text: "From a reviewer", label: "Reviewer", attachmentIndex: 0 },
      { id: "legacy", text: "Saved by an older draft", attachmentIndex: 1 },
      { id: "blank", text: "Blank label", label: "   ", attachmentIndex: 2 },
    ],
    onRemove: vi.fn(),
  });

  const cards = view.getAllByTestId("composer-quote-card");
  expect(within(cards[0]).getByText("Reviewer")).toBeTruthy();
  expect(within(cards[0]).queryByText("Quote 1")).toBeNull();
  expect(within(cards[1]).getByText("Quote 2")).toBeTruthy();
  expect(within(cards[2]).getByText("Quote 3")).toBeTruthy();
});

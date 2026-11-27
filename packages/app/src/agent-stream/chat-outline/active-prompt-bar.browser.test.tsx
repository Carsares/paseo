import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { ActivePromptBar } from "./active-prompt-bar";
import { createActivePromptPublisher } from "./model";
import { InlinePromptDirectory } from "./prompt-directory";

void i18n;

vi.mock("@/constants/layout", async (original) => ({
  ...(await original<typeof import("@/constants/layout")>()),
  useIsCompactFormFactor: () => true,
}));

const isPromptLoaded = (seq: number) => seq > 24;

it("opens the full directory from the compact prompt and selects an older unloaded entry", async () => {
  vi.stubGlobal("React", React);
  const host = document.createElement("div");
  host.style.cssText = "position:relative;width:340px;height:400px";
  document.body.appendChild(host);
  const root = createRoot(host);
  const prompts = Array.from({ length: 32 }, (_, index) => ({
    seq: index + 1,
    timestamp: new Date(index + 1).toISOString(),
    preview: `Question ${index + 1}`,
  }));
  const activePrompt = createActivePromptPublisher();
  activePrompt.publish(32, false);
  const onJumpToPrompt = vi.fn();

  try {
    act(() =>
      root.render(
        <>
          <ActivePromptBar
            prompts={prompts}
            activePrompt={activePrompt}
            onJumpToPrompt={onJumpToPrompt}
            contentMaxWidth={undefined}
          />
          <InlinePromptDirectory
            prompts={prompts}
            activePrompt={activePrompt}
            onJumpToPrompt={onJumpToPrompt}
            isPromptLoaded={isPromptLoaded}
            seq={32}
          />
        </>,
      ),
    );
    await expect.element(page.getByTestId("active-prompt-bar")).not.toBeInTheDocument();
    await page.getByTestId("prompt-directory-trigger").click();
    const menu = page.getByTestId("prompt-directory-menu");
    await expect.element(menu).toBeVisible();
    const distant = page.getByTestId("prompt-directory-item-1");
    await expect.element(distant).toHaveTextContent("Not loaded");
    await distant.click();
    expect(onJumpToPrompt).toHaveBeenCalledExactlyOnceWith(1);
    await expect.element(menu).not.toBeInTheDocument();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

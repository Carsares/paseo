import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import React, { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  AssistantFileLinkResolverProvider,
  createInlinePathOpener,
  type AssistantFileLinkResolverProviderProps,
} from "@/assistant-file-links";
import type { DirectorySuggestionResult } from "@/assistant-file-links/resolver";
import { cancelPendingFileLinkLookup } from "@/assistant-file-links/use-file-link";
import { createAssistantSelectionClipboardContent } from "@/assistant-selection-copy/content.web";
import { ToastProvider } from "@/contexts/toast-context";
import type { DesktopHostBridge } from "@/desktop/host";
import { FileMarkdownPreview } from "@/file-panels/markdown-preview";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { i18n } from "@/i18n/i18next";
import { openExternalUrl } from "@/utils/open-external-url";
import { useInlinePathFileManager } from "@/workspace/open-in-file-manager/outside-folder";
import { MarkdownRenderer, type MarkdownRendererProps } from "./renderer";

vi.mock("@/constants/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/constants/layout")>()),
  // The test theme runtime does not provide a breakpoint.
  useIsCompactFormFactor: () => window.innerWidth < 600,
}));

vi.mock("@/utils/open-external-url", () => ({
  openExternalUrl: vi.fn(async () => {}),
}));

const insets = { top: 0, right: 0, bottom: 0, left: 0 };

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.mocked(openExternalUrl).mockClear();
  await i18n.changeLanguage("en");
  await page.viewport(900, 640);
});

afterEach(() => {
  window.getSelection()?.removeAllRanges();
  cleanup();
  vi.unstubAllGlobals();
});

function renderMarkdown(
  props: MarkdownRendererProps,
  fileLinks: Omit<AssistantFileLinkResolverProviderProps, "children"> = {},
) {
  const queryClient = new QueryClient();
  const result = render(
    <QueryClientProvider client={queryClient}>
      <AssistantFileLinkResolverProvider serverId="test-host" workspaceRoot="/repo" {...fileLinks}>
        <ForgeShorthandProvider
          forge="github"
          remoteUrl="https://github.com/o/r.git"
          forgeWeb={null}
        >
          <button type="button">Before markdown</button>
          <div data-testid="assistant-message">
            <MarkdownRenderer {...props} />
          </div>
          <button type="button">After markdown</button>
        </ForgeShorthandProvider>
      </AssistantFileLinkResolverProvider>
    </QueryClientProvider>,
  );
  return result;
}

async function expectTooltip(name: string, text: string) {
  const anchor = page.getByRole("link", { name, exact: true });
  await expect.element(anchor).not.toHaveAttribute("title");
  await anchor.hover();
  const tooltip = page.getByRole("tooltip");
  await expect.poll(() => document.querySelector('[role="tooltip"]')?.textContent).toBe(text);
  await expect.element(tooltip).toBeVisible();
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
  return anchor;
}

it("shows the destination for authored, parser and recognized URLs in a compact viewport", async () => {
  await page.viewport(320, 640);
  const callback = vi.fn();
  const title = "A different title written by the author";
  const longUrl =
    "https://example.com/a-long-url-without-spaces-that-extends-past-the-width-of-the-browser-window";
  renderMarkdown({
    text: [
      "[Guide](" + longUrl + ' "' + title + '")',
      '[Same title](https://example.com/same "https://example.com/same")',
      "http://example.com/parser",
      "www.example.com",
      "https://[::1]:8059/paseo",
      "#12",
      "[Local](/repo/src/index.ts#L12-L18)",
    ].join("\n\n"),
    onLinkPress: callback,
  });
  const authored = await expectTooltip("Guide", longUrl + "\n" + title);
  await expect.element(authored).not.toHaveAttribute("data-paseo-markdown-recognized-link");
  await expect
    .poll(() => {
      const bounds = page.getByRole("tooltip").element().getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= window.innerWidth;
    })
    .toBe(true);
  await authored.click();
  expect(callback).toHaveBeenCalledWith(longUrl);

  await expectTooltip("Same title", "https://example.com/same");
  await expectTooltip("http://example.com/parser", "http://example.com/parser");
  await expectTooltip("www.example.com", "http://www.example.com");
  const recognized = await expectTooltip("https://[::1]:8059/paseo", "https://[::1]:8059/paseo");
  await expect.element(recognized).toHaveAttribute("data-paseo-markdown-recognized-link", "true");
  const forge = await expectTooltip("#12", "https://github.com/o/r/issues/12");
  await expect.element(forge).toHaveAttribute("href", "https://github.com/o/r/issues/12");
  await expectTooltip("Local", "src/index.ts:12-18");
  await page.getByRole("button", { name: "After markdown" }).hover();
  await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
});

it("exposes only validated HTTPS destinations for external Markdown", async () => {
  const callback = vi.fn();
  const getDirectorySuggestions = vi.fn(async () => ({ entries: [], error: null }));
  const { getByTestId } = renderMarkdown(
    {
      external: true,
      onLinkPress: callback,
      text: [
        '[Safe](https://example.com/docs "Public docs")',
        "https://[::1]:8059/paseo",
        "http://example.com/unsafe",
        "www.example.com",
        "a@example.com",
        "[relative](./doc.md) #12",
      ].join("\n\n"),
    },
    { client: { getDirectorySuggestions } },
  );
  const anchor = await expectTooltip("Safe", "https://example.com/docs\nPublic docs");
  await expect.element(anchor).toHaveAttribute("target", "_blank");
  await expect.element(anchor).toHaveAttribute("rel", "noopener noreferrer nofollow");
  await anchor.click();
  const recognized = await expectTooltip("https://[::1]:8059/paseo", "https://[::1]:8059/paseo");
  await recognized.click();

  const message = getByTestId("assistant-message");
  expect(Array.from(message.querySelectorAll("a"), (link) => link.getAttribute("href"))).toEqual([
    "https://example.com/docs",
    "https://[::1]:8059/paseo",
  ]);
  for (const text of [
    "http://example.com/unsafe",
    "www.example.com",
    "a@example.com",
    "relative #12",
  ]) {
    expect(message.textContent).toContain(text);
  }
  expect(vi.mocked(openExternalUrl).mock.calls).toEqual([
    ["https://example.com/docs"],
    ["https://[::1]:8059/paseo"],
  ]);
  expect(callback).not.toHaveBeenCalled();
  expect(getDirectorySuggestions).not.toHaveBeenCalled();
});

it("resolves an authored relative file on keyboard focus and opens the displayed first match", async () => {
  await page.viewport(320, 640);
  type Suggestions = Awaited<
    ReturnType<
      NonNullable<AssistantFileLinkResolverProviderProps["client"]>["getDirectorySuggestions"]
    >
  >;
  const lookup = Promise.withResolvers<Suggestions>();
  const getDirectorySuggestions = vi.fn(() => lookup.promise);
  const onOpenWorkspaceFile = vi.fn();
  renderMarkdown(
    { text: '[File](schema/x.md#L5-L8 "Schema overview")' },
    { client: { getDirectorySuggestions }, onOpenWorkspaceFile },
  );
  const link = page.getByRole("link", { name: "File" });
  await expect.element(link).toBeInTheDocument();
  expect(getDirectorySuggestions).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Before markdown" }).click();
  await userEvent.tab();
  await expect.element(link).toHaveFocus();
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toHaveTextContent("schema/x.md#L5-L8 Looking up… Schema overview");
  lookup.resolve({
    entries: [
      { path: "repo-z/schema/x.md", kind: "file" },
      { path: "repo-a/schema/x.md", kind: "file" },
    ],
    error: null,
  });
  await expect
    .element(tooltip)
    .toHaveTextContent(
      "repo-z/schema/x.md:5-8 Multiple matches. Opens this path by default. Schema overview",
    );
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => onOpenWorkspaceFile.mock.calls)
    .toEqual([
      [
        expect.objectContaining({ path: "/repo/repo-z/schema/x.md", lineStart: 5, lineEnd: 8 }),
        "preferred",
      ],
    ]);
  expect(getDirectorySuggestions).toHaveBeenCalledExactlyOnceWith({
    query: "schema/x.md",
    cwd: "/repo",
    includeFiles: true,
    includeDirectories: false,
    matchMode: "suffix",
    limit: 2,
  });
});

function createMarkdownFileClient(release: () => Promise<void>) {
  return {
    isConnected: true,
    listDirectory: async () => {
      throw new Error("Not a directory");
    },
    getDirectorySuggestions: vi.fn(
      async (): Promise<DirectorySuggestionResult> => ({
        entries: [],
        error: null,
      }),
    ),
    observeFile: vi.fn(({ cwd, path }: { cwd: string; path: string; signal?: AbortSignal }) => ({
      subscriptionId: "file",
      ready: Promise.resolve({
        subscriptionId: "file",
        requestId: "file",
        initial: {
          status: "ready" as const,
          kind: path.endsWith(".ts") ? ("text" as const) : ("binary" as const),
          cwd,
          path,
          modifiedAt: "2026-01-01T00:00:00.000Z",
          size: 1,
        },
      }),
      subscribe: () => () => {},
      release,
    })),
  };
}

it("reveals an unsupported local file and displays a desktop bridge error", async () => {
  const openTarget = vi.fn<NonNullable<NonNullable<DesktopHostBridge["editor"]>["openTarget"]>>();
  const desktop = {
    invoke: async () => ({ serverId: "local-daemon", status: "running" }),
    editor: {
      listTargets: async () => [
        {
          id: "finder",
          label: "Finder",
          kind: "file-manager",
          icon: { kind: "symbol", name: "folder" },
        },
      ],
      openTarget,
    },
  } satisfies DesktopHostBridge;
  vi.stubGlobal("paseoDesktop", desktop);
  const release = vi.fn(async () => {});
  const client = createMarkdownFileClient(release);
  const queryClient = new QueryClient();

  function MarkdownWithFileOpener({ daemonClient }: { daemonClient: typeof client }) {
    const [fileTab, setFileTab] = useState("");
    const [previewActive, setPreviewActive] = useState(true);
    const switchTab = useCallback(() => setPreviewActive(false), []);
    const { unsupportedFileReveal, openOutsideDirectory } = useInlinePathFileManager(
      "local-daemon",
      daemonClient,
    );
    const opener = useMemo(
      () =>
        createInlinePathOpener({
          workspaceRoot: "/repo",
          client: daemonClient,
          unsupportedFileReveal,
          openOutsideDirectory,
          openDirectory: () => {},
          openFile: ({ path, lineStart }) => setFileTab(lineStart ? `${path}:${lineStart}` : path),
        }),
      [daemonClient, unsupportedFileReveal, openOutsideDirectory],
    );
    useLayoutEffect(() => {
      return () => {
        cancelPendingFileLinkLookup(opener.open);
        opener.cancel();
      };
    }, [opener, previewActive]);

    return (
      <AssistantFileLinkResolverProvider
        serverId="local-daemon"
        workspaceRoot="/repo"
        client={daemonClient}
        onStartFileLinkOpen={opener.cancel}
        onOpenWorkspaceFile={opener.open}
      >
        {unsupportedFileReveal && (
          <MarkdownRenderer
            text={
              "[Download](~/Downloads/app.dmg) · [Source](./index.ts#L4) · [Another](./build.apk) · [Slow lookup](./next.ts#L5)"
            }
          />
        )}
        <button type="button" onClick={switchTab}>
          Switch tab
        </button>
        <div hidden={!previewActive}>
          <FileMarkdownPreview
            source="[Preview download](./preview.apk)"
            filePath="/repo/guide.md"
          />
        </div>
        {fileTab && <div role="tab">{fileTab}</div>}
      </AssistantFileLinkResolverProvider>
    );
  }

  render(
    <QueryClientProvider client={queryClient}>
      <SafeAreaInsetsContext.Provider value={insets}>
        <ToastProvider>
          <MarkdownWithFileOpener daemonClient={client} />
        </ToastProvider>
      </SafeAreaInsetsContext.Provider>
    </QueryClientProvider>,
  );
  await page.getByRole("link", { name: "Download", exact: true }).click();
  await expect
    .poll(() => openTarget.mock.calls)
    .toEqual([[{ editorId: "finder", workspacePath: "~", filePath: "~/Downloads/app.dmg" }]]);
  await expect.element(page.getByRole("tab")).not.toBeInTheDocument();

  await page.getByRole("link", { name: "Source" }).click();
  await expect.element(page.getByRole("tab")).toHaveTextContent("index.ts:4");
  expect(openTarget).toHaveBeenCalledTimes(1);

  openTarget.mockRejectedValueOnce(new Error("Finder could not reveal the file"));
  await page.getByRole("link", { name: "Another" }).click();
  await expect.element(page.getByText("Finder could not reveal the file")).toBeVisible();
  await expect.element(page.getByRole("tab")).toHaveTextContent("index.ts:4");
  expect(release).toHaveBeenCalledTimes(3);

  // A second click supersedes the first as soon as lookup starts.
  type Snapshot = Awaited<ReturnType<typeof client.observeFile>["ready"]>;
  const metadata = Promise.withResolvers<Snapshot>();
  const pendingRelease = vi.fn(async () => {});
  client.observeFile.mockReturnValueOnce({
    subscriptionId: "pending",
    ready: metadata.promise,
    subscribe: () => () => {},
    release: pendingRelease,
  });
  const next = Promise.withResolvers<DirectorySuggestionResult>();
  client.getDirectorySuggestions.mockReturnValueOnce(next.promise);
  await page.getByRole("link", { name: "Download", exact: true }).click();
  await expect.poll(() => client.observeFile.mock.lastCall?.[0].path).toBe("~/Downloads/app.dmg");
  const pendingSignal = client.observeFile.mock.lastCall?.[0].signal;
  await page.getByRole("link", { name: "Slow lookup" }).click();
  expect(pendingSignal?.aborted).toBe(true);
  metadata.resolve({
    subscriptionId: "pending",
    requestId: "pending",
    initial: {
      status: "ready",
      kind: "binary",
      cwd: "~",
      path: "~/Downloads/app.dmg",
      modifiedAt: "2026-01-01T00:00:00.000Z",
      size: 1,
    },
  });
  await expect.poll(() => pendingRelease.mock.calls.length).toBe(1);
  next.resolve({ entries: [{ path: "next.ts", kind: "file" }], error: null });
  await expect.element(page.getByRole("tab")).toHaveTextContent("next.ts:5");
  expect(openTarget).toHaveBeenCalledTimes(2);

  // Leaving the retained Markdown preview supersedes its lookup before it can start observation.
  const preview = Promise.withResolvers<DirectorySuggestionResult>();
  client.getDirectorySuggestions.mockReturnValueOnce(preview.promise);
  await page.getByRole("link", { name: "Preview download" }).click();
  expect(queryClient.isFetching()).toBeGreaterThan(0);
  const priorObservations = client.observeFile.mock.calls.length;
  await page.getByRole("button", { name: "Switch tab" }).click();
  preview.resolve({ entries: [{ path: "preview.apk", kind: "file" }], error: null });
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  expect(client.observeFile).toHaveBeenCalledTimes(priorObservations);
  expect(openTarget).toHaveBeenCalledTimes(2);
});

it("uses the same decoded file path and line range for hover and click", async () => {
  const getDirectorySuggestions = vi.fn(async ({ query }: { query: string }) => ({
    entries: [{ path: query, kind: "file" as const }],
    error: null,
  }));
  const onOpenWorkspaceFile = vi.fn();
  renderMarkdown(
    { text: "[Escaped](docs/a\\(b\\)-my%2520file.md#L4-L7) and `docs/my%20file.md:6-9`" },
    { client: { getDirectorySuggestions }, onOpenWorkspaceFile },
  );
  const authored = await expectTooltip("Escaped", "docs/a(b)-my%20file.md:4-7");
  await authored.click();
  const inferred = await expectTooltip("docs/my%20file.md:6-9", "docs/my%20file.md:6-9");
  await expect.element(inferred).toHaveAttribute("href", "docs/my%20file.md:6-9");
  await expect.element(inferred).toHaveAttribute("data-paseo-markdown-recognized-link", "true");
  await inferred.click();
  await expect
    .poll(() => onOpenWorkspaceFile.mock.calls)
    .toEqual([
      [
        expect.objectContaining({ path: "/repo/docs/a(b)-my%20file.md", lineStart: 4, lineEnd: 7 }),
        "preferred",
      ],
      [
        expect.objectContaining({ path: "/repo/docs/my%20file.md", lineStart: 6, lineEnd: 9 }),
        "preferred",
      ],
    ]);
  expect(getDirectorySuggestions.mock.calls.map(([input]) => input.query)).toEqual([
    "docs/a(b)-my%20file.md",
    "docs/my%20file.md",
  ]);
});

it("copies authored and recognized links without including the open tooltip", async () => {
  const { getByTestId } = renderMarkdown({
    text: '[Guide](https://example.com/doc "Authored description") http://example.com/parser `https://devbox/paseo` #12 src/index.ts',
  });
  await expectTooltip("Guide", "https://example.com/doc\nAuthored description");
  const range = document.createRange();
  range.selectNodeContents(getByTestId("assistant-message"));
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const content = createAssistantSelectionClipboardContent(selection);
  expect(content?.plainText).toBe(
    "[Guide](https://example.com/doc) [http://example.com/parser](http://example.com/parser) `https://devbox/paseo` #12 src/index.ts",
  );
  expect(content?.html).toContain(
    '<a href="https://devbox/paseo"><code>https://devbox/paseo</code></a>',
  );
  expect(content?.html).toContain('<a href="https://github.com/o/r/issues/12">#12</a>');
  expect(content?.html).not.toContain("Authored description");
  expect(content?.html).not.toContain('href="src/index.ts"');
});

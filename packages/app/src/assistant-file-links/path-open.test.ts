import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import type { FileVersion } from "@getpaseo/protocol/messages";
import { afterEach, expect, it, vi } from "vitest";
import { filePanelCatalog } from "@/file-panels/catalog";
import { parseAssistantFileLink } from "./parse";
import { createInlinePathOpener, resolveInlinePathOpen } from "./path-open";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("distinguishes dotted and extensionless folders from files using the filesystem", async () => {
  const workspaceRoot = await mkdtemp(nodePath.join(tmpdir(), "folder-link-"));
  roots.push(workspaceRoot);
  await mkdir(nodePath.join(workspaceRoot, "docs/guides"), { recursive: true });
  await mkdir(nodePath.join(workspaceRoot, "docs/reports.v1"));
  await writeFile(nodePath.join(workspaceRoot, "Makefile"), "all:\n");
  await writeFile(nodePath.join(workspaceRoot, "README.md"), "# Readme\n");
  const client = {
    listDirectory: (root: string, file: string) => readdir(nodePath.resolve(root, file)),
  };
  for (const file of ["docs/guides", "docs/reports.v1"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: "docs", workspaceRoot, client }),
    ).resolves.toEqual({ kind: "directory", directoryPath: file });
  }
  for (const file of ["Makefile", "README.md", "missing.md"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: ".", workspaceRoot, client }),
    ).resolves.toEqual({ kind: "file" });
  }
});

it("preserves explicit directory destinations and file line references", async () => {
  const workspaceRoot = "/repo";
  await expect(
    resolveInlinePathOpen({ directory: "docs/guides", workspaceRoot, client: null }),
  ).resolves.toEqual({ kind: "directory", directoryPath: "docs/guides" });
  await expect(
    resolveInlinePathOpen({
      file: "docs/guides",
      directory: "docs",
      lineStart: 12,
      workspaceRoot,
      client: null,
    }),
  ).resolves.toEqual({ kind: "file" });
});

it("keeps unavailable probes and external paths on the existing file-open path", async () => {
  for (const file of ["Makefile", "/external/folder", "C:/external/folder"]) {
    await expect(
      resolveInlinePathOpen({ file, directory: ".", workspaceRoot: "/repo", client: null }),
    ).resolves.toEqual({ kind: "file" });
  }
});

it("ignores an older probe after a newer file link opens", async () => {
  let rejectProbe!: (error: Error) => void;
  const pendingProbe = new Promise<never>((_, reject) => {
    rejectProbe = reject;
  });
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    client: {
      listDirectory: () => pendingProbe,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const first = opener.open({ raw: "./first.md", path: "/repo/first.md" }, "preferred");
  await opener.open({ raw: "./second.md:2", path: "/repo/second.md", lineStart: 2 }, "preferred");
  rejectProbe(new Error("Not a directory"));
  await first;
  expect(opened).toEqual(["second.md"]);
});

it("ignores a pending probe when its view is left", async () => {
  let resolveProbe!: (value: unknown) => void;
  const pendingProbe = new Promise((resolve) => {
    resolveProbe = resolve;
  });
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    client: {
      listDirectory: () => pendingProbe,
      getDirectorySuggestions: async () => ({ entries: [], error: null }),
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const pending = opener.open({ raw: "./docs", path: "/repo/docs" }, "preferred");
  opener.cancel();
  resolveProbe({});
  await pending;
  expect(opened).toEqual([]);
});

it("sends folders outside the workspace away from the workspace Files panel", async () => {
  const workspaceFolders: string[] = [];
  const outsideFolders: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/Users/me/repo",
    client: null,
    openFile: () => {},
    openDirectory: (directory) => {
      workspaceFolders.push(directory);
    },
    openOutsideDirectory: (directory) => {
      outsideFolders.push(directory);
    },
  });
  for (const raw of ["~/Downloads/contracts/", "/tmp/reports/", "/Users/me/repo/docs/"]) {
    await opener.open({ raw, path: raw }, "preferred");
  }
  expect(outsideFolders).toEqual(["~/Downloads/contracts", "/tmp/reports"]);
  expect(workspaceFolders).toEqual(["docs"]);
});

it("keeps a later selection when an earlier nested-file lookup finishes last", async () => {
  const lookup = Promise.withResolvers<{
    entries: Array<{ path: string; kind: "file" }>;
    error: null;
  }>();
  const queries: string[] = [];
  const opened: string[] = [];
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    resolveRelativeFiles: true,
    client: {
      listDirectory: async () => {
        throw new Error("Not a directory");
      },
      getDirectorySuggestions: async ({ query }: { query: string }) => {
        queries.push(query);
        return lookup.promise;
      },
    },
    openFile: (location) => {
      opened.push(location.path);
    },
    openDirectory: (directory) => {
      opened.push(directory);
    },
    openOutsideDirectory: (directory) => {
      opened.push(directory);
    },
  });
  const earlier = opener.open(
    { raw: "schema/x.md:2", path: "/repo/schema/x.md", lineStart: 2 },
    "side",
  );
  await Promise.resolve();
  expect(queries).toEqual(["schema/x.md"]);
  await opener.open({ raw: "./guide.md:2", path: "/repo/guide.md", lineStart: 2 }, "side");
  lookup.resolve({ entries: [{ path: "repo-a/schema/x.md", kind: "file" }], error: null });
  await earlier;
  expect(opened).toEqual(["guide.md"]);
});

const binaryVersion = {
  status: "ready",
  cwd: "/repo",
  path: "build.zip",
  size: 1,
  modifiedAt: "2026-01-01T00:00:00.000Z",
  revision: "1",
  kind: "binary",
} satisfies FileVersion;

function createDesktopOpener(version: Promise<FileVersion> = Promise.resolve(binaryVersion)) {
  const release = vi.fn(async () => {});
  const observeFile = vi.fn((_input: { cwd: string; path: string; signal?: AbortSignal }) => ({
    subscriptionId: "observation",
    ready: version.then((initial) => ({ initial, subscriptionId: "observation", requestId: "1" })),
    subscribe: () => () => {},
    release,
  }));
  const client = {
    isConnected: true,
    observeFile,
    listDirectory: vi.fn(async () => {
      throw new Error("Not a directory");
    }),
    getDirectorySuggestions: async () => ({ entries: [], error: null }),
  };
  const openInFileManager = vi.fn(async () => {});
  const reportError = vi.fn();
  const openFile = vi.fn();
  const openOutsideDirectory = vi.fn();
  const opener = createInlinePathOpener({
    workspaceRoot: "/repo",
    client,
    openFile,
    openDirectory: vi.fn(),
    openOutsideDirectory,
    unsupportedFileReveal: {
      client,
      panels: filePanelCatalog([
        { id: "plugin:archive/preview", builtin: false, files: { extensions: ["tar"] } },
      ]),
      open: openInFileManager,
      onError: reportError,
    },
  });
  return {
    opener,
    client,
    observeFile,
    release,
    openFile,
    openInFileManager,
    openOutsideDirectory,
    reportError,
  };
}

it.each([
  ["./dist/app.zip", "/repo", "dist/app.zip", "/repo/dist/app.zip"],
  ["/repo/dist/app.zip", "/repo", "dist/app.zip", "/repo/dist/app.zip"],
  ["/tmp/app.apk", "/", "/tmp/app.apk", "/tmp/app.apk"],
  ["~/Downloads/app.dmg", "~", "~/Downloads/app.dmg", "~/Downloads/app.dmg"],
  ["file://localhost/tmp/app.apk", "/", "/tmp/app.apk", "/tmp/app.apk"],
])("reveals %s after releasing its metadata subscription", async (href, cwd, path, filePath) => {
  const { opener, observeFile, release, openFile, openInFileManager } = createDesktopOpener();
  const target = parseAssistantFileLink(href, { workspaceRoot: "/repo", explicitLink: true })!;
  await opener.open(target, "preferred");
  expect(observeFile).toHaveBeenCalledExactlyOnceWith({
    cwd,
    path,
    signal: expect.any(AbortSignal),
  });
  expect(release).toHaveBeenCalledTimes(1);
  expect(release.mock.invocationCallOrder[0]).toBeLessThan(
    openInFileManager.mock.invocationCallOrder[0],
  );
  expect(openInFileManager).toHaveBeenCalledExactlyOnceWith({ workspacePath: cwd, filePath });
  expect(openFile).not.toHaveBeenCalled();
});

it.each([
  ["src.ts", "text"],
  ["README.md", "text"],
  ["index.html", "text"],
  ["image.png", "image"],
  ["archive.tar", "binary"],
] as const)(
  "opens %s in its matching panel with the original line and disposition",
  async (path, kind) => {
    const { opener, openFile, openInFileManager } = createDesktopOpener(
      Promise.resolve({ ...binaryVersion, kind }),
    );
    await opener.open({ raw: path, path, lineStart: 3, lineEnd: 8 }, "side");
    expect(openFile).toHaveBeenCalledExactlyOnceWith({ path, lineStart: 3, lineEnd: 8 }, "side");
    expect(openInFileManager).not.toHaveBeenCalled();
  },
);

it.each([
  { ...binaryVersion, kind: undefined },
  { status: "missing", cwd: "/repo", path: "build.zip" },
  { status: "error", cwd: "/repo", path: "build.zip", error: "Permission denied" },
] satisfies FileVersion[])(
  "keeps the existing file handler when metadata is unavailable ($status)",
  async (version) => {
    const { opener, release, openFile, openInFileManager } = createDesktopOpener(
      Promise.resolve(version),
    );
    await opener.open({ raw: "build.zip", path: "build.zip" }, "preferred");
    expect(release).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenCalledExactlyOnceWith({ path: "build.zip" }, "preferred");
    expect(openInFileManager).not.toHaveBeenCalled();
  },
);

it("does not probe or reveal a remotely addressed file URL", async () => {
  const { opener, observeFile, openFile, openInFileManager, openOutsideDirectory } =
    createDesktopOpener();
  const file = parseAssistantFileLink("file://remote.test/tmp/build.zip")!;
  const folder = parseAssistantFileLink("file://remote.test/tmp/")!;
  await opener.open(file, "preferred");
  await opener.open(folder, "preferred");
  expect(openFile).toHaveBeenCalledExactlyOnceWith({ path: "/tmp/build.zip" }, "preferred");
  expect(openOutsideDirectory).toHaveBeenCalledExactlyOnceWith("/tmp", false);
  expect(observeFile).not.toHaveBeenCalled();
  expect(openInFileManager).not.toHaveBeenCalled();
});

it("releases the observation and uses the file handler when the metadata request rejects", async () => {
  const metadata = Promise.withResolvers<FileVersion>();
  const { opener, release, openFile, openInFileManager } = createDesktopOpener(metadata.promise);
  const pending = opener.open({ raw: "build.zip", path: "build.zip", lineStart: 1 }, "preferred");
  await Promise.resolve();
  metadata.reject(new Error("Request failed"));
  await pending;
  expect(release).toHaveBeenCalledTimes(1);
  expect(openFile).toHaveBeenCalledTimes(1);
  expect(openInFileManager).not.toHaveBeenCalled();
});

it("aborts an old file observation when the view is left", async () => {
  const metadata = Promise.withResolvers<FileVersion>();
  const { opener, observeFile, release, openFile, openInFileManager } = createDesktopOpener(
    metadata.promise,
  );
  const pending = opener.open({ raw: "build.zip", path: "build.zip", lineStart: 1 }, "preferred");
  await Promise.resolve();
  const signal = observeFile.mock.calls[0][0].signal;
  opener.cancel();
  expect(signal?.aborted).toBe(true);
  metadata.resolve(binaryVersion);
  await pending;
  expect(release).toHaveBeenCalledTimes(1);
  expect(openFile).not.toHaveBeenCalled();
  expect(openInFileManager).not.toHaveBeenCalled();
});

it("uses the file handler if the host disconnects during the metadata request", async () => {
  const metadata = Promise.withResolvers<FileVersion>();
  const { opener, client, openFile, openInFileManager } = createDesktopOpener(metadata.promise);
  const pending = opener.open({ raw: "build.zip", path: "build.zip", lineStart: 1 }, "preferred");
  await Promise.resolve();
  client.isConnected = false;
  metadata.resolve(binaryVersion);
  await pending;
  expect(openFile).toHaveBeenCalledTimes(1);
  expect(openInFileManager).not.toHaveBeenCalled();
});

it("reports a rejected file manager call without opening a file tab", async () => {
  const { opener, openInFileManager, reportError, openFile } = createDesktopOpener();
  const error = new Error("Finder failed");
  openInFileManager.mockRejectedValueOnce(error);
  await opener.open({ raw: "build.zip", path: "build.zip" }, "preferred");
  expect(reportError).toHaveBeenCalledExactlyOnceWith(error);
  expect(openFile).not.toHaveBeenCalled();
});

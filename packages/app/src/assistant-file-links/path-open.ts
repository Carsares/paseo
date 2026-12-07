import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { normalizeInlinePathTarget, type InlinePathTarget } from "./parse";
import {
  resolveFilePreviewReadTarget,
  type FilePreviewReadTarget,
} from "@/file-explorer/preview-target";
import { resolveFilePanel, type FilePanelCandidate } from "@/file-panels/resolve";
import {
  normalizeWorkspaceFileLocation,
  type WorkspaceFileLocation,
  type OpenFileDisposition,
} from "@/workspace/file-open";
import { isAbsolutePath } from "@/utils/path";
import { resolveMissingNestedRelativeFile, type GetDirectorySuggestions } from "./resolver";

interface PathOpenInput {
  file?: string;
  directory: string;
  lineStart?: number;
  workspaceRoot: string;
  client: { listDirectory(root: string, path: string): Promise<unknown> } | null;
}

type PathOpenTarget =
  | { kind: "file" }
  | { kind: "directory"; directoryPath: string }
  | { kind: "outsideDirectory"; directoryPath: string };

export interface UnsupportedFileReveal {
  client: Pick<DaemonClient, "isConnected" | "observeFile">;
  panels: readonly FilePanelCandidate[];
  open(input: { workspacePath: string; filePath: string }): Promise<void>;
  onError(error: unknown): void;
}

function hasRemoteFileAuthority(raw: string): boolean {
  const authority = /^file:[/\\]{2}([^/\\?#]*)/i.exec(raw.trim())?.[1];
  return Boolean(authority && authority.toLowerCase() !== "localhost");
}

async function readFileVersion(
  client: UnsupportedFileReveal["client"],
  target: FilePreviewReadTarget,
  signal: AbortSignal,
) {
  const observation = client.observeFile({ ...target, signal });
  try {
    return (await observation.ready).initial;
  } finally {
    await observation.release();
  }
}

async function resolveUnsupportedFileTarget(
  reveal: UnsupportedFileReveal,
  target: FilePreviewReadTarget,
  path: string,
  signal: AbortSignal,
) {
  // FilePane owns the error UI for paths whose metadata could not be read.
  const version = await readFileVersion(reveal.client, target, signal).catch(() => undefined);
  if (version?.status !== "ready" || !version.kind) return null;
  const { candidates } = resolveFilePanel({
    file: { path, kind: version.kind },
    candidates: reveal.panels,
    associations: {},
  });
  if (candidates.length > 0) return null;

  const { cwd, path: readPath } = target;
  const filePath =
    cwd === "~" || isAbsolutePath(readPath)
      ? readPath
      : `${cwd.replace(/[\\/]+$/, "")}/${readPath}`;
  return { workspacePath: cwd, filePath };
}

// Workspace paths arrive relative to the root; anything still absolute or
// home-relative lives outside it, where the Files panel cannot list it.
function isOutsideWorkspacePath(pathValue: string): boolean {
  return isAbsolutePath(pathValue) || pathValue === "~" || pathValue.startsWith("~/");
}

/** Resolve workspace folders from filesystem facts, including names that contain dots. */
export async function resolveInlinePathOpen(input: PathOpenInput): Promise<PathOpenTarget> {
  if (!input.file) {
    return isOutsideWorkspacePath(input.directory)
      ? { kind: "outsideDirectory", directoryPath: input.directory }
      : { kind: "directory", directoryPath: input.directory };
  }
  if (
    input.lineStart !== undefined ||
    isOutsideWorkspacePath(input.file) ||
    !input.workspaceRoot.trim() ||
    !input.client
  ) {
    return { kind: "file" };
  }
  try {
    await input.client.listDirectory(input.workspaceRoot, input.file);
  } catch {
    return { kind: "file" };
  }
  return { kind: "directory", directoryPath: input.file };
}

export function createInlinePathOpener(input: {
  workspaceRoot: string;
  client: {
    listDirectory(root: string, path: string): Promise<unknown>;
    getDirectorySuggestions: GetDirectorySuggestions;
  } | null;
  resolveRelativeFiles?: boolean;
  unsupportedFileReveal?: UnsupportedFileReveal | null;
  openFile: (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => void;
  openDirectory: (path: string) => void;
  openOutsideDirectory: (path: string, allowLocalFileManager: boolean) => void;
}) {
  let generation = 0;
  let pendingObservation: AbortController | undefined;
  const cancel = () => {
    generation += 1;
    pendingObservation?.abort();
    pendingObservation = undefined;
  };
  const openFileLocation = async (
    location: WorkspaceFileLocation,
    disposition: OpenFileDisposition,
    ownGeneration: number,
    allowReveal: boolean,
  ) => {
    const reveal = input.unsupportedFileReveal;
    if (allowReveal && reveal?.client.isConnected) {
      const readTarget = resolveFilePreviewReadTarget({
        path: location.path,
        workspaceRoot: input.workspaceRoot,
      });
      if (readTarget) {
        pendingObservation = new AbortController();
        const desktopTarget = await resolveUnsupportedFileTarget(
          reveal,
          readTarget,
          location.path,
          pendingObservation.signal,
        );
        if (ownGeneration !== generation) return;
        pendingObservation = undefined;
        if (desktopTarget && reveal.client.isConnected) {
          await reveal.open(desktopTarget).catch((error: unknown) => {
            if (ownGeneration === generation) reveal.onError(error);
          });
          return;
        }
      }
    }
    input.openFile(location, disposition);
  };
  return {
    async open(
      target: InlinePathTarget,
      disposition: OpenFileDisposition,
      { revealUnsupportedFile = true } = {},
    ) {
      cancel();
      const ownGeneration = generation;
      const allowLocalFileManager = !hasRemoteFileAuthority(target.raw);
      const normalized = normalizeInlinePathTarget(target.path, input.workspaceRoot);
      if (!normalized) return;
      const destination = await resolveInlinePathOpen({
        ...normalized,
        lineStart: target.lineStart,
        workspaceRoot: input.workspaceRoot,
        client: input.client,
      });
      if (ownGeneration !== generation) return;
      if (destination.kind === "directory") {
        input.openDirectory(destination.directoryPath);
        return;
      }
      if (destination.kind === "outsideDirectory") {
        input.openOutsideDirectory(destination.directoryPath, allowLocalFileManager);
        return;
      }
      const resolvedTarget =
        input.resolveRelativeFiles && input.client && !target.workspaceLookupComplete
          ? await resolveMissingNestedRelativeFile({
              target,
              workspaceRoot: input.workspaceRoot,
              getDirectorySuggestions: input.client.getDirectorySuggestions.bind(input.client),
            })
          : target;
      if (ownGeneration !== generation) return;
      const resolved = normalizeInlinePathTarget(resolvedTarget.path, input.workspaceRoot);
      if (!resolved?.file) return;
      const location = normalizeWorkspaceFileLocation({
        path: resolved.file,
        lineStart: resolvedTarget.lineStart,
        lineEnd: resolvedTarget.lineEnd,
      });
      if (location) {
        await openFileLocation(
          location,
          disposition,
          ownGeneration,
          revealUnsupportedFile && allowLocalFileManager,
        );
      }
    },
    cancel,
  };
}

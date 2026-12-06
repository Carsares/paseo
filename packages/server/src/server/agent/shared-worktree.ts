import { realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { runGitCommand } from "../../utils/run-git-command.js";
import { getRelativePathInsideRoot } from "../../utils/path.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import type { WorkspaceTask } from "./task-ledger/index.js";
import { isActiveWorkspaceTask, isNormalizedTouchedFile } from "./task-ledger/touched-files.js";

export interface SharedWorktreePeer {
  workspaceId: string;
  mainAgentId: string;
  taskId: string;
  touchedFiles: string[];
}

export interface PhysicalWorktree {
  key: string;
  root: string;
}

const WORKTREE_CACHE_TTL_MS = 30_000;
const MAX_CACHED_DIRECTORIES = 256;
const worktrees = new Map<
  string,
  {
    expires: number;
    result: Promise<PhysicalWorktree | null>;
  }
>();

async function resolveWorktree(cwd: string): Promise<PhysicalWorktree | null> {
  try {
    const { stdout } = await runGitCommand(["rev-parse", "--show-toplevel", "--absolute-git-dir"], {
      cwd,
    });
    const [reportedRoot, reportedGitDir] = stdout.trimEnd().split(/\r?\n/);
    if (!reportedRoot || !reportedGitDir) return null;
    const [root, gitDir] = await Promise.all([realpath(reportedRoot), realpath(reportedGitDir)]);
    return { key: JSON.stringify([root, gitDir]), root };
  } catch {
    // A deleted, inaccessible, or non-Git checkout has no shared worktree.
    return null;
  }
}

async function readCheckout(cwd: string) {
  let directory: string;
  try {
    directory = await realpath(cwd);
  } catch {
    return null;
  }
  const now = Date.now();
  let entry = worktrees.get(directory);
  if (!entry || entry.expires <= now) {
    worktrees.delete(directory);
    entry = { expires: now + WORKTREE_CACHE_TTL_MS, result: resolveWorktree(directory) };
    worktrees.set(directory, entry);
    if (worktrees.size > MAX_CACHED_DIRECTORIES) worktrees.delete(worktrees.keys().next().value!);
  }
  const tree = await entry.result;
  return tree && { directory, tree };
}

export async function readSharedCheckoutPair(sourceCwd: string, targetCwd: string) {
  const [source, target] = await Promise.all([readCheckout(sourceCwd), readCheckout(targetCwd)]);
  return source && target && source.tree.key === target.tree.key ? target : null;
}

export function isSharedWorktreeCandidate(
  source: PersistedWorkspaceRecord,
  target: PersistedWorkspaceRecord,
) {
  return (
    !source.archivedAt &&
    !source.background &&
    !target.archivedAt &&
    !target.background &&
    target.workspaceId !== source.workspaceId &&
    target.projectId === source.projectId
  );
}

function pathsRelativeToRoot(directory: string, root: string, paths: readonly string[]) {
  const result = new Set<string>();
  for (const file of paths) {
    if (!isNormalizedTouchedFile(file)) continue;
    const relative = getRelativePathInsideRoot(root, path.resolve(directory, file))?.replaceAll(
      "\\",
      "/",
    );
    if (relative && isNormalizedTouchedFile(relative)) {
      result.add(process.platform === "win32" ? relative.toLowerCase() : relative);
    }
  }
  return [...result].sort();
}

export function projectSharedWorktreeTasks(
  checkout: NonNullable<Awaited<ReturnType<typeof readSharedCheckoutPair>>>,
  workspaceId: string,
  mainAgentId: string,
  tasks: readonly WorkspaceTask[],
): SharedWorktreePeer[] {
  return tasks.filter(isActiveWorkspaceTask).flatMap(({ taskId, touchedFiles }) => {
    const files = pathsRelativeToRoot(checkout.directory, checkout.tree.root, touchedFiles ?? []);
    return files.length ? [{ workspaceId, mainAgentId, taskId, touchedFiles: files }] : [];
  });
}

export function matchSharedWorktreePaths(
  peers: readonly SharedWorktreePeer[],
  paths: readonly string[],
) {
  const requested = new Set(
    process.platform === "win32" ? paths.map((file) => file.toLowerCase()) : paths,
  );
  return peers.flatMap(({ touchedFiles, ...peer }) => {
    const matchedPaths = touchedFiles.filter((file) => requested.has(file));
    return matchedPaths.length ? [{ ...peer, matchedPaths }] : [];
  });
}

export function sharedWorktreeAlignmentKey(
  tree: PhysicalWorktree,
  targetWorkspaceId: string,
  alignment:
    | { phase: "post_commit"; commitSha: string }
    | {
        phase: "pre_write" | "check_blocked";
        source: [string, string];
        target: [string, string];
        matchedPaths: string[];
      },
) {
  const key =
    alignment.phase === "post_commit"
      ? [targetWorkspaceId, alignment.commitSha.toLowerCase()]
      : [
          tree.key,
          alignment.phase,
          [alignment.source, alignment.target].sort(([left], [right]) => left.localeCompare(right)),
          alignment.matchedPaths,
        ];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex");
}

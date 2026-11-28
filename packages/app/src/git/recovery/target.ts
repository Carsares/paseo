import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import { useSessionStore } from "@/stores/session-store";
import {
  normalizeWorkspacePath,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
import { matchesRecoveryScope, type RecoveryScope } from "./draft";

const COMMIT_HEAD_LOOKUP_TIMEOUT_MS = 3_000;

export function captureRecoveryScope(
  scope: Omit<RecoveryScope, "workspaceId">,
  ownerWorkspaceId?: string,
): RecoveryScope {
  const focused = getFocusedWorkspaceSelection();
  const workspaces = useSessionStore.getState().sessions[scope.serverId]?.workspaces;
  const key = resolveWorkspaceMapKeyByIdentity({ workspaces, workspaceId: focused?.workspaceId });
  const workspace = key ? workspaces?.get(key) : undefined;
  const matchesOwner = ownerWorkspaceId === undefined || ownerWorkspaceId === focused?.workspaceId;
  const matchesDirectory =
    workspace &&
    normalizeWorkspacePath(workspace.workspaceDirectory) === normalizeWorkspacePath(scope.cwd);
  const workspaceId =
    matchesOwner && matchesDirectory && focused?.serverId === scope.serverId
      ? focused.workspaceId
      : null;
  return { ...scope, workspaceId };
}

export async function verifyRecoveryBranch(client: DaemonClient, scope: RecoveryScope) {
  const status = await client.getCheckoutStatus(scope.cwd);
  return matchesCheckout(scope, status);
}

function matchesCheckout(
  scope: RecoveryScope,
  status: Awaited<ReturnType<DaemonClient["getCheckoutStatus"]>>,
) {
  if (!status.isGit || status.error || status.cwd !== scope.cwd) return false;
  return matchesRecoveryScope(scope, {
    ...captureRecoveryScope(scope),
    repoRoot: status.repoRoot,
    branch: status.currentBranch,
  });
}

export async function readLegacyCommitHead(
  client: Pick<DaemonClient, "listCheckoutWorktrees">,
  scope: RecoveryScope,
): Promise<string | null> {
  // Older hosts may never answer the lookup. The commit can still proceed without recovery.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const worktrees = await Promise.race([
      client.listCheckoutWorktrees(scope.cwd),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), COMMIT_HEAD_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    const worktree = worktrees?.find(
      (entry) =>
        entry.containsCwd &&
        normalizeWorkspacePath(entry.path) === normalizeWorkspacePath(scope.repoRoot) &&
        entry.branchName === scope.branch,
    );
    return worktree?.head || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyLegacyCommitTarget(
  client: DaemonClient,
  scope: RecoveryScope,
  baseline: string,
) {
  const [status, changes] = await Promise.all([
    client.getCheckoutStatus(scope.cwd),
    // The status RPC can serve the workspace watcher's previous snapshot.
    client.getCheckoutDiff(scope.cwd, { mode: "uncommitted" }),
  ]);
  if (
    !matchesCheckout(scope, status) ||
    !status.isDirty ||
    changes.error ||
    changes.cwd !== scope.cwd
  ) {
    return false;
  }
  if (!changes.files.length && !changes.diffTooLarge) return false;
  return (await readLegacyCommitHead(client, scope)) === baseline;
}

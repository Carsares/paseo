import type {
  CheckoutCommitResponse,
  CheckoutGitWorkingTree,
  WorkbenchErrorCode,
} from "@getpaseo/protocol/messages";

type CommitError = NonNullable<CheckoutCommitResponse["payload"]["error"]>;

export class CheckoutCommitFailure extends Error {
  readonly code: CommitError["code"] | null;

  constructor(message: string, code: CommitError["code"] | null) {
    super(message);
    this.name = "CheckoutCommitFailure";
    this.code = code;
  }
}

export interface RecoveryScope {
  serverId: string;
  workspaceId: string | null;
  cwd: string;
  repoRoot: string;
  branch: string | null;
}

export interface RecoveryDraft {
  scope: RecoveryScope;
  kind: "commit" | "rebase" | "merge" | "check";
  subject: string;
  evidence: string;
  truncated: boolean;
  missingLogs: boolean;
}

const MAX_EVIDENCE = 6_000;

export function makeRecoveryDraft({
  evidence,
  ...input
}: Omit<RecoveryDraft, "truncated">): RecoveryDraft {
  const truncated = evidence.length > MAX_EVIDENCE;
  const excerpt =
    input.kind === "check" ? evidence.slice(-MAX_EVIDENCE) : evidence.slice(0, MAX_EVIDENCE);
  return { ...input, evidence: excerpt, truncated };
}

export function matchesRecoveryScope(expected: RecoveryScope, current: RecoveryScope): boolean {
  return (
    expected.workspaceId !== null &&
    expected.workspaceId === current.workspaceId &&
    expected.serverId === current.serverId &&
    expected.cwd === current.cwd &&
    expected.repoRoot === current.repoRoot &&
    expected.branch === current.branch
  );
}

export function recoveryConflictKey(input: {
  operation: string;
  path: string;
  fingerprint: string;
  rebaseId: string | null;
}): string {
  return JSON.stringify([input.operation, input.rebaseId, input.path, input.fingerprint]);
}

export function isCommitRecoveryFailure(response: {
  success: boolean;
  errorCode?: WorkbenchErrorCode;
  pushError?: string | null;
  newHeadSha?: string | null;
}) {
  // Structured precondition failures already have an actionable notice. A local
  // commit that succeeded can also return a separate push or verification error.
  return !response.success && !response.errorCode && !response.pushError && !response.newHeadSha;
}

export function stagingRecoveryKey(tree: CheckoutGitWorkingTree): string {
  const paths = (entries: CheckoutGitWorkingTree["staged"]) =>
    entries.map(({ path, oldPath, status }) => JSON.stringify([path, oldPath, status])).sort();
  return JSON.stringify([
    tree.repoRoot,
    tree.currentBranch,
    tree.headSha,
    tree.operationState,
    paths(tree.staged),
    paths(tree.unstaged),
    [...tree.untracked].sort(),
    tree.conflicts.map(({ path, status }) => JSON.stringify([path, status])).sort(),
  ]);
}

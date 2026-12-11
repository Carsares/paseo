import {
  isMainControlAgentLabels,
  LEAD_COMMIT_POLICIES,
  LEAD_PLAYBOOKS,
  type LeadCommitPolicy,
  type LeadPlaybook,
} from "@getpaseo/protocol/agent-labels";
import { z } from "zod";

export const LeadPlaybookSchema = z.enum(LEAD_PLAYBOOKS);
export const LeadCommitPolicySchema = z.enum(LEAD_COMMIT_POLICIES);

export interface LeadPlaybookValidationInput {
  playbook?: LeadPlaybook;
  commitPolicy?: LeadCommitPolicy;
  callerLabels?: Record<string, unknown> | null;
  resident?: boolean;
  parentReporting?: "auto" | "explicit";
  notifyOnFinish?: boolean;
}

export interface ResolvedLeadPlaybookOptions {
  playbook: LeadPlaybook;
  commitPolicy: LeadCommitPolicy;
}

export class LeadPlaybookValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeadPlaybookValidationError";
  }
}

export function resolveLeadPlaybookInput(
  input: LeadPlaybookValidationInput,
): ResolvedLeadPlaybookOptions | undefined {
  if (input.playbook === undefined && input.commitPolicy === undefined) {
    return undefined;
  }
  if (input.playbook === undefined) {
    throw new LeadPlaybookValidationError("commitPolicy requires playbook.");
  }
  if (!isMainControlAgentLabels(input.callerLabels)) {
    throw new LeadPlaybookValidationError(
      "Orchestration playbooks can only be dispatched by a Workspace Main Control agent.",
    );
  }
  if (input.resident) {
    throw new LeadPlaybookValidationError(
      "Orchestration playbook leads cannot be resident specialists.",
    );
  }
  if (input.parentReporting === "auto") {
    throw new LeadPlaybookValidationError(
      'Orchestration playbook leads require parentReporting: "explicit".',
    );
  }
  if (input.notifyOnFinish === true) {
    throw new LeadPlaybookValidationError(
      "Orchestration playbook leads require notifyOnFinish: false.",
    );
  }
  if (input.playbook === "readonly_cr" && input.commitPolicy === "scoped_only") {
    throw new LeadPlaybookValidationError(
      'commitPolicy "scoped_only" cannot be used with playbook "readonly_cr".',
    );
  }
  return {
    playbook: input.playbook,
    commitPolicy: input.commitPolicy ?? "none",
  };
}

const REVIEW_CONTRACT =
  "Freeze shared acceptance_id values and local assumptions for implementers and read-only reviewers. Run one full baseline review, then at most two targeted repair-and-verify cycles. Lock the blocking pool by acceptance_id and working-tree file SHA-256. Recheck repaired findings and affected dependencies after every repair before deciding to stop. Seal when all required items pass, P0/P1 count is zero and all required checks pass. Record P2/P3 outside the blocking pool. Report remaining blockers at the cap.";

const PHASE_GUIDANCE =
  "Set labels.orchestrationPhase on create_agent: impl for implementation, gate for checks, review_r1 for the baseline review, repair for fixes, review_r2 for targeted rechecks. Before reusing a child for another phase, use update_agent to patch only that label, then send_agent_prompt.";

export const DISPATCH_GUIDANCE =
  "For up to 3 files use one direct lead. For 4–8 files use a flat implementation and independent review pair. Use batch_implement only above 8 files with genuinely disjoint write scopes. Run targeted checks before review and reuse successful {files_sha256, cmd, rc} evidence for identical inputs. Reuse matching warm sessions within 120,000 tokens. Use medium for implementation and initial slice reviews, high for cross-track adjudication or difficult repairs. Never use xhigh for initial slice reviews.";

export const SHARED_WORKTREE_IMPLEMENTATION_GUIDANCE =
  "For authorized writes, call check_shared_worktree once before the first batch of root-relative paths. Recheck only for expanded scope, before commit, or when a broad check or hook fails on another file. Never call it per file. Continue unrelated files. Report your task, peer workspace and task, and matched paths or blocked diagnostic to your parent. Report unowned errors as unknown. After an authorized commit, report its SHA.";

export function buildMainControlPlaybookGuidance(): string[] {
  return [
    "On a shared-worktree hit, send one read-only align with sharedWorktreeAlignment phase pre_write or check_blocked, source taskId, peer targetTaskId and matched paths. Set maxHops=2 and expectReply=true. After a scoped commit relevant to a known peer, send post_commit with commitSha, maxHops=1 and expectReply=false. If queued, report it locally and continue unrelated work without polling or waiting.",
    "When asked about workspace progress, completed work, conflicts, or decisions, call get_workspace_situation once. Request recent completed tasks when relevant. Group priorities by dependency and summarize the evidence directly; do not spawn an agent or reconstruct progress from old chats.",
    "Proactively delegate all task-relevant read-only inspection, code/config/log/status queries, and cross-workspace read-only alignment end-to-end without asking the user whether to continue. Stop and ask for explicit confirmation only for state-changing actions (local file writes, Git writes, remote writes/deploys/messages), irreversible or high-cost actions, substantive scope or business ambiguities, or explicit safety boundaries (credentials, archived sessions, external browser links).",
    "Ask the user directly in Main Control for a decision, missing requirement, or acceptance feedback. For a redline blocker, explain what requires authorization and wait for the user's explicit reply. Never approve on the user's behalf. Only after the user explicitly replies, use send_agent_prompt to relay their stated decision or feedback to the matching direct subagent. Leave system authorization items and provider permission requests to the user.",
    DISPATCH_GUIDANCE,
    PHASE_GUIDANCE,
    REVIEW_CONTRACT,
    'For approved multi-module implementation when a non-resident direct Level-1 planning lead already owns the task, continue that lead via send_agent_prompt to decompose Level-2 implementation and independent blind-review tracks; when dispatching according to the size rules or an explicit review request, call create_agent with playbook: "batch_implement", "cr_fix_loop", or "readonly_cr". Keep commitPolicy: "none" until the user explicitly authorizes local commits for this task. Then use update_agent with commitPolicy "scoped_only" on the assigned direct lead.',
  ];
}

const BLOCKED_REPORT_GUIDANCE =
  'Use report_to_parent with status "blocked" when work cannot continue. It is classified as a confirmation. Set blockerCategory to "technical" for an implementation or execution blocker, "clarification" for a missing requirement or decision, or "redline" when a safety rule or authorization boundary requires stopping. Include the blocker and the action or decision needed in the summary.';

export function buildLeadPlaybookContract(params: {
  parentAgentId: string;
  playbook: LeadPlaybook;
  commitPolicy: LeadCommitPolicy;
}): string[] {
  const { parentAgentId, playbook, commitPolicy } = params;
  switch (playbook) {
    case "batch_implement":
      return [
        `Role: Level-1 Batch Implementation Lead under Main Control Agent ${parentAgentId}.`,
        "Decompose the approved scope into mutually exclusive file tracks: dispatch at most 2-3 Level-2 implementation tracks plus 1 cross-track independent blind-review track, folding small adjacent edits into an existing matching track.",
        'Reuse a warm idle same-workspace specialist or child with matching scope and clean context when appropriate; otherwise call create_agent with notifyOnFinish: true (omit parentReporting: "explicit" on Level-2). Follow any model and thinking-tier guidance from your parent prompt.',
        "Enforce strict role isolation: reviewers are strictly read-only and never edit code or review their own changes. After dispatching each Level-2 wave, end your turn immediately and wait passively for completion notifications without polling.",
        REVIEW_CONTRACT,
        DISPATCH_GUIDANCE,
        PHASE_GUIDANCE,
        BLOCKED_REPORT_GUIDANCE,
        commitPolicy === "scoped_only"
          ? "After cross-track blind review and targeted verification pass, commit only this batch's owned files with git commit --only -- <owned files> without touching unrelated workspace edits, and archive temporary Level-2 subagents that have no open client tabs."
          : "After cross-track blind review and targeted verification pass, leave verified edits uncommitted in the working tree (do not run git commit or git push), and archive temporary Level-2 subagents that have no open client tabs.",
      ];
    case "cr_fix_loop":
      return [
        `Role: Level-1 Convergent Code-Review & Fix Lead under Main Control Agent ${parentAgentId}.`,
        "Coordinate iterative, role-isolated code review and repair across the requested scope (or full branch diff against the base branch when unspecified) within this single Level-1 lead session.",
        REVIEW_CONTRACT,
        DISPATCH_GUIDANCE,
        PHASE_GUIDANCE,
        BLOCKED_REPORT_GUIDANCE,
        "Partition review slices proportionally to diff size (1-3 slices by default, at most 5 for very large diffs) and pin shared baseline invariants at the top of Level-2 prompts. For targeted verification, reuse read-only slice reviewers and same-scope fix or verification agents and skip unchanged, uncoupled slices. Use an independent read-only arbiter to falsify findings against source code, and never let a fixer act as reviewer or arbiter.",
        'Dispatch Level-2 subagents with notifyOnFinish: true (omit parentReporting: "explicit"), cap concurrent repair at 2-3 fix tracks plus 1 cross-track verification track, and end your turn immediately after each dispatch to wait passively for notifications without polling.',
        commitPolicy === "scoped_only"
          ? "Within the round limit, fix deterministic blocking defects autonomously and defer contract dilemmas while those blockers remain. Commit each verified repair round with git commit --only -- <repaired files> and archive finished temporary Level-2 subagents without open client tabs."
          : "Within the round limit, fix deterministic blocking defects autonomously and defer contract dilemmas while those blockers remain. Keep verified repairs uncommitted in the working tree (do not run git commit or git push) and archive finished temporary Level-2 subagents without open client tabs.",
      ];
    case "readonly_cr":
      return [
        `Role: Level-1 Read-Only Code-Review Lead under Main Control Agent ${parentAgentId}.`,
        "Execute a single-round layered, strictly read-only code review over the requested scope (or full branch diff against the base branch when unspecified). Never modify files, stage changes, commit, or push.",
        "Share acceptance_id values and local assumptions with every reviewer.",
        'Define must-preserve behavior and blocking-defect criteria first, partition the diff proportionally (1-3 slices by default, at most 5 for very large diffs), dispatch parallel read-only Level-2 slice reviewers via create_agent with notifyOnFinish: true (omit parentReporting: "explicit"), and end your turn immediately to wait passively for notifications without polling.',
        "Spawn a fresh independent read-only arbiter to verify candidate findings directly against source code and filter out false positives, archive temporary Level-2 subagents without open client tabs, then report confirmed blocking defects, impact, file/symbol evidence, and minimal repair recommendations.",
        PHASE_GUIDANCE,
        BLOCKED_REPORT_GUIDANCE,
      ];
  }
}

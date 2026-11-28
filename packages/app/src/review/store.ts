import { useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ComposerAttachment } from "@/attachments/types";
import type { ParsedDiffFile } from "@/git/use-diff-query";
import {
  addCommentToState,
  clearReviewInState,
  deleteCommentFromState,
  normalizePersistedState,
  type ReviewDraftComment,
  type ReviewDraftMode,
  type ReviewDraftSide,
  type ReviewDraftStoreState,
  type StagedReviewRenameHistory,
  serializeReviewDraftState,
  SerializedReviewDraftStateSchema,
  updateCommentInState,
  type ReviewCommentVersion,
  type ReviewCommentAnchor,
  type ReviewDraftCommentUpdates,
} from "@/review/state";
import { buildReviewDiffIdentity, resolveReviewComment } from "./anchor";
import type { FeedbackPhase, FeedbackRecipient } from "./feedback";
import { generateMessageId } from "@/types/stream";
import { buildNumberedDiffHunks, type NumberedDiffLine } from "@/utils/diff-layout";
import type {
  AgentAttachment,
  CheckoutGitFile,
  CheckoutGitWorkingTree,
} from "@getpaseo/protocol/messages";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

export type { ReviewDraftComment, ReviewDraftMode, ReviewDraftSide } from "@/review/state";

const STORE_VERSION = 6;
const CONTEXT_RADIUS = 3;
const EMPTY_REVIEW_DRAFT_COMMENTS: ReviewDraftComment[] = [];

type ReviewAttachment = Extract<AgentAttachment, { type: "review" }>;
type ReviewAttachmentContextLine = ReviewAttachment["comments"][number]["context"]["targetLine"];
type ReviewComposerAttachment = Extract<ComposerAttachment, { kind: "review" }>;
const sourceCommentsByAttachment = new WeakMap<ReviewComposerAttachment, ReviewDraftComment[]>();

export function getReviewAttachmentSourceComments(
  attachment: ReviewComposerAttachment,
): readonly ReviewDraftComment[] {
  return sourceCommentsByAttachment.get(attachment) ?? EMPTY_REVIEW_DRAFT_COMMENTS;
}

export interface BuildReviewDraftKeyInput {
  serverId: string;
  workspaceId?: string | null;
  cwd: string;
  mode: ReviewDraftMode;
  baseRef?: string | null;
  ignoreWhitespace: boolean;
}

type BuildReviewDraftScopeKeyInput = Omit<BuildReviewDraftKeyInput, "mode">;

export interface BuildReviewAttachmentSnapshotInput {
  reviewDraftKey: string;
  cwd: string;
  mode: ReviewDraftMode;
  baseRef?: string | null;
  comments: readonly ReviewDraftComment[];
  diffFiles: readonly ParsedDiffFile[];
}

export type ReviewDraftCommentInput = Omit<ReviewDraftComment, "id" | "createdAt" | "updatedAt"> &
  Partial<Pick<ReviewDraftComment, "id" | "createdAt" | "updatedAt">>;

export type ReviewDraftCommentVersion = ReviewCommentVersion;

function buildReviewCommentVersion(comment: ReviewDraftComment): ReviewCommentVersion {
  return {
    body: comment.body,
    updatedAt: comment.updatedAt,
    filePath: comment.filePath,
    side: comment.side,
    lineNumber: comment.lineNumber,
    ...(comment.anchor?.diffIdentity ? { diffIdentity: comment.anchor.diffIdentity } : {}),
  };
}

function matchesReviewCommentVersion(
  comment: ReviewDraftComment,
  version: ReviewCommentVersion,
): boolean {
  return (
    comment.body === version.body &&
    comment.updatedAt === version.updatedAt &&
    (version.filePath === undefined || comment.filePath === version.filePath) &&
    (version.side === undefined || comment.side === version.side) &&
    (version.lineNumber === undefined || comment.lineNumber === version.lineNumber) &&
    (version.diffIdentity === undefined || comment.anchor?.diffIdentity === version.diffIdentity)
  );
}

interface ReviewDraftStoreActions {
  addComment: (input: { key: string; comment: ReviewDraftCommentInput }) => ReviewDraftComment;
  updateComment: (input: {
    key: string;
    id: string;
    updates: ReviewDraftCommentUpdates;
    updatedAt?: string;
  }) => void;
  deleteComment: (input: { key: string; id: string }) => void;
  clearReview: (input: { key: string }) => void;
}

type ReviewSubmissionPhase = Extract<FeedbackPhase, { kind: "sending" | "failed" }>;

interface ReviewSubmission {
  id: string;
  key: string;
  versions: ReadonlyMap<string, ReviewCommentVersion>;
  phase: ReviewSubmissionPhase;
}

interface StagedDeletionBinding {
  headSha: string;
  diffIdentity: string;
}

type StoredReviewComment = ReviewDraftComment & { stagedDeletion?: StagedDeletionBinding };
type StagedDeletionView = StagedDeletionBinding & { key: string };
type ReviewDraftStore = Omit<ReviewDraftStoreState, "drafts"> &
  ReviewDraftStoreActions & {
    drafts: Record<string, StoredReviewComment[]>;
    submissions: ReviewSubmission[];
    stagedDeletionViews: Record<string, StagedDeletionView>;
  };

const deletionEditorAnchors = new WeakMap<
  ReviewCommentAnchor,
  { key: string; id: string; binding: StagedDeletionBinding }
>();

function encodeKeyPart(value: string): string {
  return encodeURIComponent(value.trim());
}

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (trimmed === "/") {
    return trimmed;
  }
  return trimmed.replace(/\/+$/, "");
}

function normalizeBaseRef(baseRef: string | null | undefined): string {
  return baseRef?.trim() ?? "";
}

function buildReviewDraftScopeParts(input: BuildReviewDraftScopeKeyInput): string[] {
  const workspaceId = input.workspaceId?.trim();
  // workspaceId is opaque; do not parse this key back into a path.
  const workspacePart = workspaceId
    ? `workspace=${encodeKeyPart(workspaceId)}`
    : `cwd=${encodeKeyPart(normalizeCwd(input.cwd))}`;

  return [
    "review",
    `server=${encodeKeyPart(input.serverId)}`,
    workspacePart,
    `base=${encodeKeyPart(normalizeBaseRef(input.baseRef))}`,
    `ignoreWhitespace=${input.ignoreWhitespace ? "true" : "false"}`,
  ];
}

export function buildReviewDraftKey(input: BuildReviewDraftKeyInput): string {
  const [prefix, serverPart, workspacePart, basePart, whitespacePart] =
    buildReviewDraftScopeParts(input);
  return [prefix, serverPart, workspacePart, `mode=${input.mode}`, basePart, whitespacePart].join(
    ":",
  );
}

interface StagingReviewScope {
  serverId: string;
  workspaceId: string;
  repoRoot: string;
  layer: "staged" | "unstaged";
}

export function buildStagingReviewDraftKey(scope: StagingReviewScope, path: string): string {
  return JSON.stringify([
    "staging-review",
    scope.serverId,
    scope.workspaceId,
    scope.repoRoot,
    scope.layer,
    path,
  ]);
}

function readStagedReviewPath(key: string): string | undefined {
  if (!key.startsWith("[")) return undefined;
  try {
    const parts: unknown = JSON.parse(key);
    if (!Array.isArray(parts) || parts.length !== 6) return undefined;
    const [kind, serverId, workspaceId, repoRoot, layer, path] = parts;
    if (
      kind === "staging-review" &&
      layer === "staged" &&
      typeof path === "string" &&
      [serverId, workspaceId, repoRoot].every((value) => typeof value === "string")
    )
      return path;
  } catch {
    // Ignore malformed key tuples.
  }
  return undefined;
}

function migrateReviewDraftState(value: unknown, version: number): ReviewDraftStoreState {
  const state = normalizePersistedState(value);
  if (version >= 4) return state;
  const drafts = { ...state.drafts };
  const legacyStagedDrafts = { ...state.legacyStagedDrafts };
  for (const [key, comments] of Object.entries(drafts)) {
    if (readStagedReviewPath(key) === undefined) continue;
    // These versions did not persist the Git source of a staged path bucket.
    // Hold its records outside the editor and sender until Git confirms each one.
    if (comments.length) legacyStagedDrafts[key] = comments;
    delete drafts[key];
  }
  return { ...state, drafts, legacyStagedDrafts };
}

// Persist bound comments in their own draft buckets so only this store interprets
// their ownership. The serialized review comment schema stays the same.
function serializeReviewDraftStore(state: ReviewDraftStore): ReviewDraftStoreState {
  const drafts: ReviewDraftStoreState["drafts"] = {};
  for (const [key, comments] of Object.entries(state.drafts)) {
    if (!comments.some(({ stagedDeletion }) => stagedDeletion)) {
      drafts[key] = comments;
      continue;
    }
    for (const { stagedDeletion, ...comment } of comments) {
      const storageKey = stagedDeletion
        ? JSON.stringify([
            "staged-deletion-review",
            key,
            stagedDeletion.headSha,
            stagedDeletion.diffIdentity,
          ])
        : key;
      (drafts[storageKey] ??= []).push(comment);
    }
  }
  return serializeReviewDraftState({ ...state, drafts });
}

function readStagedDeletionBinding(storageKey: string) {
  if (!storageKey.startsWith('["staged-deletion-review",')) return;
  try {
    const parts: unknown = JSON.parse(storageKey);
    if (!Array.isArray(parts) || parts.length !== 4) return;
    const [, key, headSha, diffIdentity] = parts;
    if (
      typeof key === "string" &&
      readStagedReviewPath(key) !== undefined &&
      typeof headSha === "string" &&
      headSha &&
      typeof diffIdentity === "string" &&
      diffIdentity
    )
      return { key, binding: { headSha, diffIdentity } };
  } catch {
    // Ignore malformed key tuples.
  }
}

function hydrateReviewDraftStore(value: unknown, current: ReviewDraftStore): ReviewDraftStore {
  const state = normalizePersistedState(value);
  const drafts: ReviewDraftStore["drafts"] = { ...state.drafts };
  for (const [storageKey, comments] of Object.entries(state.drafts)) {
    const stored = readStagedDeletionBinding(storageKey);
    if (!stored) continue;
    delete drafts[storageKey];
    const { key, binding } = stored;
    const target = drafts[key] ?? [];
    const restored = comments.map((comment) =>
      Object.assign({}, comment, { stagedDeletion: binding }),
    );
    for (const comment of restored) rememberDeletionEditorAnchor(key, comment);
    drafts[key] = [...target, ...restored];
  }
  return { ...current, ...state, drafts, stagedDeletionViews: {} };
}

function rememberDeletionEditorAnchor(key: string, comment: StoredReviewComment): void {
  if (comment.anchor && comment.stagedDeletion)
    deletionEditorAnchors.set(comment.anchor, {
      key,
      id: comment.id,
      binding: comment.stagedDeletion,
    });
}

function selectedDeletionView(state: ReviewDraftStore, key: string) {
  return Object.values(state.stagedDeletionViews).find((view) => view.key === key);
}

function matchesDeletionBinding(
  view: StagedDeletionView | undefined,
  binding: StagedDeletionBinding,
) {
  return view?.headSha === binding.headSha && view.diffIdentity === binding.diffIdentity;
}

const visibleDrafts = new WeakMap<
  StoredReviewComment[],
  { view?: StagedDeletionView; comments: StoredReviewComment[] }
>();

function visibleReviewComments(state: ReviewDraftStore, key: string) {
  const comments = state.drafts[key];
  if (!comments?.some(({ stagedDeletion }) => stagedDeletion)) return comments;
  const view = selectedDeletionView(state, key);
  const cached = visibleDrafts.get(comments);
  if (cached && cached.view === view) return cached.comments;
  const visible = comments.filter(
    ({ stagedDeletion }) => !stagedDeletion || matchesDeletionBinding(view, stagedDeletion),
  );
  visibleDrafts.set(comments, { view, comments: visible });
  return visible;
}

export function getStagingReviewRenameSource(
  files: readonly CheckoutGitFile[],
  path: string,
  diffOldPath?: string,
): string | undefined {
  const matches = files.filter((file) => file.path === path);
  const file = matches.length === 1 ? matches[0] : undefined;
  const oldPath = file?.status === "renamed" ? file.oldPath : undefined;
  if (!oldPath || oldPath === path || (diffOldPath && diffOldPath !== oldPath)) return undefined;
  if (
    files.some(
      (candidate) =>
        candidate !== file &&
        (candidate.path === oldPath || candidate.oldPath === oldPath || candidate.oldPath === path),
    )
  )
    return undefined;
  return oldPath;
}

export function migrateStagingReviewDraft(
  scope: StagingReviewScope,
  oldPath: string,
  path: string,
  file?: ParsedDiffFile,
): void {
  useReviewDraftStore.setState((state) =>
    moveStagingReviewDraft(state, scope, oldPath, path, file ? { file } : undefined),
  );
}

function moveStagingReviewDraft(
  state: ReviewDraftStore,
  scope: StagingReviewScope,
  oldPath: string,
  path: string,
  destination?: { file?: ParsedDiffFile },
): ReviewDraftStore {
  if (!oldPath || oldPath === path) return state;
  const sourceKey = buildStagingReviewDraftKey(scope, oldPath);
  const targetKey = buildStagingReviewDraftKey(scope, path);
  const source = state.drafts[sourceKey]?.filter((comment) => !comment.stagedDeletion);
  if (!source?.length) return state;
  const { merged, moved, remappedIds } = mergeStagingReviewComments(
    state,
    sourceKey,
    targetKey,
    source,
  );
  const projections = new Map<ReviewCommentVersion, ReviewCommentVersion>();
  if (destination) {
    for (const index of moved) {
      merged[index] = projectRenamedReviewComment(
        merged[index]!,
        oldPath,
        path,
        destination.file,
        projections,
      );
    }
  }
  const drafts = { ...state.drafts, [targetKey]: merged };
  const retained = state.drafts[sourceKey]!.filter((comment) => comment.stagedDeletion);
  if (retained.length) drafts[sourceKey] = retained;
  else delete drafts[sourceKey];
  const retainedIds = new Set(retained.map(({ id }) => id));
  const submissions = state.submissions.flatMap((batch) =>
    batch.key === sourceKey
      ? moveReviewSubmission(batch, targetKey, retainedIds, remappedIds, projections)
      : applyReviewProjections(batch, projections),
  );
  return { ...state, drafts, submissions };
}

function moveReviewSubmission(
  batch: ReviewSubmission,
  key: string,
  retainedIds: ReadonlySet<string>,
  remappedIds: ReadonlyMap<string, string>,
  projections: ReadonlyMap<ReviewCommentVersion, ReviewCommentVersion>,
): ReviewSubmission[] {
  const retained = new Map<string, ReviewCommentVersion>();
  const moved = new Map<string, ReviewCommentVersion>();
  for (const [id, version] of batch.versions) {
    if (retainedIds.has(id)) retained.set(id, version);
    else moved.set(remappedIds.get(id) ?? id, projections.get(version) ?? version);
  }
  return [
    ...(retained.size ? [{ ...batch, versions: retained }] : []),
    ...(moved.size ? [{ ...batch, key, versions: moved }] : []),
  ];
}

function mergeStagingReviewComments(
  state: ReviewDraftStore,
  sourceKey: string | undefined,
  targetKey: string,
  source: readonly StoredReviewComment[],
) {
  const merged = [...(state.drafts[targetKey] ?? [])];
  const indexes = new Map(merged.map((comment, index) => [comment.id, index]));
  const remappedIds = new Map<string, string>();
  const moved = new Set<number>();
  const isSubmitting = (key: string | undefined, id: string) =>
    state.submissions.some(
      (batch) => batch.key === key && batch.phase.kind === "sending" && batch.versions.has(id),
    );
  for (const comment of source) {
    const existingIndex = indexes.get(comment.id);
    if (existingIndex === undefined) {
      indexes.set(comment.id, merged.length);
      moved.add(merged.length);
      merged.push(comment);
      continue;
    }
    const existing = merged[existingIndex]!;
    const sourceSending = isSubmitting(sourceKey, comment.id);
    const targetSending = isSubmitting(targetKey, existing.id);
    if (
      !existing.stagedDeletion &&
      !comment.stagedDeletion &&
      !(sourceSending && targetSending) &&
      existing.createdAt === comment.createdAt &&
      matchesReviewCommentVersion(existing, buildReviewCommentVersion(comment)) &&
      JSON.stringify(existing.anchor ?? null) === JSON.stringify(comment.anchor ?? null)
    ) {
      moved.add(existingIndex);
      merged[existingIndex] = {
        ...existing,
        resolvedAt: existing.resolvedAt ?? comment.resolvedAt,
        sentVersion: sourceSending
          ? comment.sentVersion
          : (existing.sentVersion ?? comment.sentVersion),
      };
    } else {
      // Preserve both records if conflicting data reused a comment ID.
      const id = generateMessageId();
      remappedIds.set(comment.id, id);
      moved.add(merged.length);
      merged.push({ ...comment, id });
    }
  }
  return { merged, moved, remappedIds };
}

function projectRenamedReviewComment(
  comment: ReviewDraftComment,
  oldPath: string,
  path: string,
  file: ParsedDiffFile | undefined,
  projections: Map<ReviewCommentVersion, ReviewCommentVersion>,
): ReviewDraftComment {
  if (!comment.anchor || comment.filePath !== oldPath) return comment;
  const resolution = file && resolveReviewComment({ ...comment, filePath: path }, [file]);
  return projectReviewComment(
    comment,
    {
      filePath: path,
      lineNumber: resolution?.target?.lineNumber ?? comment.lineNumber,
      locationStatus: resolution?.status ?? "missing",
    },
    projections,
  );
}

type ReviewRenameTree = Pick<
  CheckoutGitWorkingTree,
  "headSha" | "currentBranch" | "staged" | "unstaged" | "untracked" | "conflicts"
>;
type ObservedRename = StagedReviewRenameHistory["files"][number];
// A return to the HEAD path appears as a modification. Compare the last loaded patch
// within this session before treating that modification as a continuation.
const observedPatches = new WeakMap<ObservedRename, string>();

function referencesPath(file: CheckoutGitFile, path: string): boolean {
  return file.path === path || file.oldPath === path;
}

function getObservedRenameDestination(
  files: readonly CheckoutGitFile[],
  previous: ObservedRename,
): CheckoutGitFile | undefined {
  const related = files.filter((entry) => referencesPath(entry, previous.origin));
  const [entry] = related;
  if (!entry || related.length !== 1) return undefined;
  if (files.some((candidate) => candidate !== entry && referencesPath(candidate, previous.path))) {
    // The intermediate path can be occupied by another file with its own verified HEAD source.
    // An unexplained occupant (for example an added path) leaves the old draft where it is.
    const otherOrigin = getStagingReviewRenameSource(files, previous.path);
    if (!otherOrigin || otherOrigin === previous.origin) return undefined;
  }
  const renamed = getStagingReviewRenameSource(files, entry.path) === previous.origin;
  const returned = entry.path === previous.origin && entry.status === "modified";
  return renamed || returned ? entry : undefined;
}

function getStagedRenameHistory(
  state: ReviewDraftStoreState,
  scope: StagingReviewScope,
  tree: ReviewRenameTree,
): StagedReviewRenameHistory | undefined {
  const history = state.stagedRenames?.[buildStagingReviewDraftKey(scope, "")];
  if (tree.headSha && history?.headSha === tree.headSha && history.branch === tree.currentBranch)
    return history;
  return undefined;
}

export function observeStagingReviewRename(
  scope: StagingReviewScope,
  tree: ReviewRenameTree,
  file?: ParsedDiffFile,
): void {
  const selected = file && (file.status === "ok" || file.status === undefined) ? file : undefined;
  const source = selected
    ? getStagingReviewRenameSource(tree[scope.layer], selected.path, selected.oldPath)
    : undefined;
  if (scope.layer === "unstaged") {
    if (source && selected && !tree.untracked.includes(source))
      migrateStagingReviewDraft(scope, source, selected.path, selected);
    return;
  }

  const { headSha, currentBranch: branch } = tree;
  const stagedDiff = selected && !selected.isNew && !selected.isDeleted ? selected : undefined;
  useReviewDraftStore.setState((state) => {
    const deletionView = getStagedDeletionView(scope, tree, selected);
    let next = observeStagedDeletionView(state, scope, deletionView);
    if (!headSha) return next;
    const previousFiles = getStagedRenameHistory(state, scope, tree)?.files ?? [];
    const files = [...previousFiles];
    const isConflicted = (path: string) =>
      tree.conflicts.some((conflict) => conflict.path === path);

    for (const [index, previous] of previousFiles.entries()) {
      const { origin, path } = previous;
      const match = matchStagedRename(tree, previous, previousFiles, stagedDiff, source);
      if (!match) continue;
      if (path !== match.path) {
        files[index] = { origin, path: match.path };
        next = moveStagingReviewDraft(next, scope, path, match.path, { file: match.diff });
      }
      if (match.patch) observedPatches.set(files[index]!, match.patch);
    }

    if (
      source &&
      stagedDiff &&
      !isConflicted(source) &&
      !isConflicted(stagedDiff.path) &&
      !files.some(
        ({ origin, path }) => origin === source || path === source || path === stagedDiff.path,
      )
    ) {
      const observed = { origin: source, path: stagedDiff.path };
      observedPatches.set(observed, JSON.stringify(stagedDiff.hunks));
      files.push(observed);
      next = moveStagingReviewDraft(next, scope, source, stagedDiff.path, { file: stagedDiff });
    }
    next = recoverLegacyStagedDrafts(
      next,
      scope,
      tree,
      files,
      stagedDiff,
      source,
      deletionView && selected ? { view: deletionView, diff: selected } : undefined,
    );
    if (
      files.length === previousFiles.length &&
      files.every((entry, i) => entry === previousFiles[i])
    )
      return next;
    return {
      ...next,
      stagedRenames: {
        ...state.stagedRenames,
        [buildStagingReviewDraftKey(scope, "")]: { headSha, branch, files },
      },
    };
  });
}

function recoverLegacyStagedDrafts(
  state: ReviewDraftStore,
  scope: StagingReviewScope,
  tree: ReviewRenameTree,
  files: ObservedRename[],
  selected: ParsedDiffFile | undefined,
  selectedSource: string | undefined,
  deletion: { view: StagedDeletionView; diff: ParsedDiffFile } | undefined,
): ReviewDraftStore {
  const pending = state.legacyStagedDrafts;
  if (!pending) return state;
  let next = state;
  const legacyStagedDrafts = { ...pending };
  let selectedIdentity: string | undefined;
  for (const [key, comments] of Object.entries(pending)) {
    const storedPath = readStagedReviewPath(key);
    if (storedPath === undefined || buildStagingReviewDraftKey(scope, storedPath) !== key) continue;
    const remaining = comments.filter((comment) => {
      const anchor = comment.anchor;
      if (!anchor) return true;
      const origin = anchor.oldPath ?? anchor.filePath;
      const entry = getLegacyStagedDestination(tree, origin);
      if (!entry) return true;
      const ownerConflict = files.some(
        (owner) => (owner.origin === origin) !== (owner.path === entry.path),
      );
      if (ownerConflict) return true;
      if (entry.status === "renamed") {
        const diff =
          selected?.path === entry.path && selectedSource === origin ? selected : undefined;
        rememberRecoveredRename(files, origin, entry.path, diff);
        next = restoreLegacyStagedComment(
          next,
          scope,
          entry.path,
          projectRenamedReviewComment(comment, comment.filePath, entry.path, diff, new Map()),
        );
        return false;
      }
      if (anchor.oldPath || storedPath !== origin) return true;
      if (entry.status === "deleted") {
        if (
          deletion?.view.key !== key ||
          deletion.view.diffIdentity !== anchor.diffIdentity ||
          !matchesLegacyStagedDeletion(entry, deletion.diff, comment, anchor)
        )
          return true;
        const { headSha, diffIdentity } = deletion.view;
        next = restoreLegacyStagedComment(next, scope, origin, {
          ...comment,
          stagedDeletion: { headSha, diffIdentity },
        });
      } else {
        if (selected?.path !== origin) return true;
        if ((selectedIdentity ??= buildReviewDiffIdentity(selected)) !== anchor.diffIdentity)
          return true;
        next = restoreLegacyStagedComment(next, scope, origin, comment);
      }
      return false;
    });
    if (remaining.length === comments.length) continue;
    if (remaining.length) legacyStagedDrafts[key] = remaining;
    else delete legacyStagedDrafts[key];
  }
  return next === state ? state : { ...next, legacyStagedDrafts };
}

function matchesLegacyStagedDeletion(
  entry: CheckoutGitFile,
  diff: ParsedDiffFile,
  comment: ReviewDraftComment,
  anchor: ReviewCommentAnchor,
): boolean {
  if (
    entry.oldPath !== undefined ||
    diff.oldPath !== undefined ||
    comment.filePath !== entry.path ||
    anchor.filePath !== entry.path ||
    comment.side !== "old" ||
    anchor.side !== "old" ||
    anchor.lineType !== "remove" ||
    comment.lineNumber !== anchor.lineNumber
  )
    return false;
  // v3 has no historical HEAD SHA. After checking the full patch fingerprint,
  // resolve the original removed line against the loaded, complete patch.
  return resolveReviewComment(comment, [diff]).target?.lineNumber === anchor.lineNumber;
}

function completeStagedDeletion(file: ParsedDiffFile): boolean {
  if (!file.isDeleted || file.isNew || file.oldPath !== undefined || file.additions !== 0)
    return false;
  if (file.status !== undefined && file.status !== "ok") return false;
  let deletions = 0;
  for (const hunk of file.hunks) {
    const lines = hunk.lines.filter(({ type }) => type !== "header");
    if (hunk.newCount !== 0 || lines.length !== hunk.oldCount) return false;
    if (lines.some(({ type }) => type !== "remove")) return false;
    deletions += lines.length;
  }
  return deletions > 0 && deletions === file.deletions;
}

function getStagedDeletionView(
  scope: StagingReviewScope,
  tree: ReviewRenameTree,
  file?: ParsedDiffFile,
): StagedDeletionView | undefined {
  if (!tree.headSha || !file || !completeStagedDeletion(file)) return;
  const entry = getLegacyStagedDestination(tree, file.path);
  if (entry?.status !== "deleted" || entry.oldPath !== undefined) return;
  return {
    key: buildStagingReviewDraftKey(scope, file.path),
    headSha: tree.headSha,
    diffIdentity: buildReviewDiffIdentity(file),
  };
}

function observeStagedDeletionView(
  state: ReviewDraftStore,
  scope: StagingReviewScope,
  view: StagedDeletionView | undefined,
): ReviewDraftStore {
  const scopeKey = buildStagingReviewDraftKey(scope, "");
  const previous = state.stagedDeletionViews[scopeKey];
  if (
    previous?.key === view?.key &&
    previous?.headSha === view?.headSha &&
    previous?.diffIdentity === view?.diffIdentity
  )
    return state;
  const stagedDeletionViews = { ...state.stagedDeletionViews };
  if (view) stagedDeletionViews[scopeKey] = view;
  else delete stagedDeletionViews[scopeKey];
  return { ...state, stagedDeletionViews };
}

function getLegacyStagedDestination(
  tree: ReviewRenameTree,
  origin: string,
): CheckoutGitFile | undefined {
  const [entry, other] = tree.staged.filter((candidate) => referencesPath(candidate, origin));
  if (!entry || other) return undefined;
  if (tree.conflicts.some(({ path }) => path === origin || path === entry.path)) return undefined;
  if (entry.path === origin && (entry.status === "modified" || entry.status === "deleted"))
    return entry;
  if (getStagingReviewRenameSource(tree.staged, entry.path) === origin) return entry;
  return undefined;
}

function rememberRecoveredRename(
  files: ObservedRename[],
  origin: string,
  path: string,
  diff?: ParsedDiffFile,
): void {
  let owner = files.find((candidate) => candidate.origin === origin);
  if (!owner) {
    owner = { origin, path };
    files.push(owner);
  }
  if (diff) observedPatches.set(owner, JSON.stringify(diff.hunks));
}

function restoreLegacyStagedComment(
  state: ReviewDraftStore,
  scope: StagingReviewScope,
  path: string,
  comment: StoredReviewComment,
): ReviewDraftStore {
  const key = buildStagingReviewDraftKey(scope, path);
  const { merged } = mergeStagingReviewComments(state, undefined, key, [
    // A prior process cannot still settle a persisted sent version.
    comment.sentVersion ? { ...comment, sentVersion: null } : comment,
  ]);
  if (comment.stagedDeletion) rememberDeletionEditorAnchor(key, merged.at(-1)!);
  return { ...state, drafts: { ...state.drafts, [key]: merged } };
}

function matchStagedRename(
  tree: ReviewRenameTree,
  previous: ObservedRename,
  previousFiles: readonly ObservedRename[],
  selected: ParsedDiffFile | undefined,
  source: string | undefined,
) {
  const entry = getObservedRenameDestination(tree.staged, previous);
  if (!entry) return undefined;
  const { origin, path } = previous;
  if (tree.conflicts.some((conflict) => [origin, path, entry.path].includes(conflict.path)))
    return undefined;
  if (previousFiles.some((other) => other !== previous && other.path === entry.path))
    return undefined;

  const returned = entry.path === origin;
  const diff =
    selected?.path === entry.path && (returned ? !selected.oldPath : source === origin)
      ? selected
      : undefined;
  const patch = diff && JSON.stringify(diff.hunks);
  if (returned && path !== origin && (!patch || observedPatches.get(previous) !== patch))
    return undefined;
  return { path: entry.path, diff, patch };
}

function canOpenStagedReview(
  state: ReviewDraftStoreState,
  scope: StagingReviewScope,
  tree: ReviewRenameTree,
  file: ParsedDiffFile,
): boolean {
  const source = getStagingReviewRenameSource(tree.staged, file.path, file.oldPath);
  const entry = tree.staged.find((candidate) => candidate.path === file.path);
  if (file.oldPath && file.oldPath !== entry?.oldPath) return false;
  if (entry?.status === "renamed" && (file.isNew || file.isDeleted)) return false;
  const history = getStagedRenameHistory(state, scope, tree);
  const owner = history?.files.find(({ path }) => path === file.path);
  if (!owner) return true;
  return (
    getObservedRenameDestination(tree.staged, owner)?.path === file.path &&
    (source === owner.origin || (file.path === owner.origin && !file.oldPath))
  );
}

export function useStagingReviewRename(
  { serverId, workspaceId, repoRoot, layer }: StagingReviewScope,
  tree: ReviewRenameTree,
  active: boolean,
  file?: ParsedDiffFile,
): boolean {
  const hydrated = useSyncExternalStore(
    useReviewDraftStore.persist.onFinishHydration,
    useReviewDraftStore.persist.hasHydrated,
    () => false,
  );
  const scope = useMemo(
    () => ({ serverId, workspaceId, repoRoot, layer }),
    [serverId, workspaceId, repoRoot, layer],
  );
  const [observed, setObserved] = useState<{
    scope: StagingReviewScope;
    tree: ReviewRenameTree;
    file: ParsedDiffFile;
  }>();
  const canOpen = useReviewDraftStore(
    (state) => layer !== "staged" || !file || canOpenStagedReview(state, scope, tree, file),
  );
  useLayoutEffect(() => {
    if (active && hydrated) observeStagingReviewRename(scope, tree, file);
    setObserved(active && hydrated && file ? { scope, tree, file } : undefined);
  }, [scope, tree, file, active, hydrated]);
  // The diff and worktree stream separately. Wait for both to identify this file and
  // for migration to finish before an editor or attachment uses its path.
  return (
    active &&
    hydrated &&
    canOpen &&
    observed?.scope === scope &&
    observed.tree === tree &&
    observed.file === file
  );
}

function createDraftComment(input: ReviewDraftCommentInput): ReviewDraftComment {
  const now = new Date().toISOString();
  return {
    id: input.id ?? generateMessageId(),
    filePath: input.filePath,
    side: input.side,
    lineNumber: input.lineNumber,
    body: input.body,
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? input.createdAt ?? now,
    anchor: input.anchor,
    anchorStatus: input.anchorStatus ?? "pending",
    locationStatus: input.locationStatus,
    resolvedAt: input.resolvedAt,
    sentVersion: input.sentVersion,
  };
}

export const useReviewDraftStore = create<ReviewDraftStore>()(
  persist(
    (set) => ({
      drafts: {},
      submissions: [],
      stagedDeletionViews: {},
      addComment: ({ key, comment }) => {
        const nextComment = createDraftComment(comment);
        set((state) => addCommentToState(state, { key, comment: nextComment }));
        return nextComment;
      },
      updateComment: ({ key, id, updates, updatedAt }) => {
        set((state) => {
          if (!visibleReviewComments(state, key)?.some((comment) => comment.id === id))
            return state;
          return updateCommentInState(state, {
            key,
            id,
            updates,
            updatedAt: updatedAt ?? new Date().toISOString(),
          });
        });
      },
      deleteComment: (input) => {
        set((state) => {
          if (!visibleReviewComments(state, input.key)?.some(({ id }) => id === input.id))
            return state;
          return {
            ...deleteCommentFromState(state, input),
            submissions: removeSubmissionComments(state.submissions, input.key, input.id),
          };
        });
      },
      clearReview: (input) => {
        set((state) => {
          const visible = new Set(visibleReviewComments(state, input.key));
          const hidden = state.drafts[input.key]?.filter((comment) => !visible.has(comment));
          const cleared = clearReviewInState(state, input);
          return {
            drafts: hidden?.length ? { ...cleared.drafts, [input.key]: hidden } : cleared.drafts,
            submissions: [...visible].reduce(
              (batches, { id }) => removeSubmissionComments(batches, input.key, id),
              state.submissions,
            ),
          };
        });
      },
    }),
    {
      name: "@paseo:review-draft-store",
      version: STORE_VERSION,
      storage: createValidatedPersistStorage(AsyncStorage, SerializedReviewDraftStateSchema),
      partialize: serializeReviewDraftStore,
      migrate: async (state, version) => migrateReviewDraftState(state, version),
      merge: hydrateReviewDraftStore,
    },
  ),
);

function toContextLine(line: NumberedDiffLine): ReviewAttachmentContextLine | null {
  if (line.line.type === "header") {
    return null;
  }
  return {
    oldLineNumber: line.oldLineNumber,
    newLineNumber: line.newLineNumber,
    type: line.line.type,
    content: line.line.content,
  };
}

function findTarget(input: { comment: ReviewDraftComment; diffFiles: readonly ParsedDiffFile[] }): {
  file: ParsedDiffFile;
  hunkHeader: string;
  hunkLines: NumberedDiffLine[];
  targetIndex: number;
  targetLine: NumberedDiffLine;
} | null {
  const resolution = resolveReviewComment(input.comment, input.diffFiles);
  if (!resolution.file || !resolution.target) return null;
  const hunk = buildNumberedDiffHunks(resolution.file).find(
    (candidate) => candidate.hunkIndex === resolution.target!.hunkIndex,
  );
  if (!hunk) return null;
  const targetIndex = hunk.lines.findIndex((line) => {
    const cell = input.comment.side === "old" ? line.oldCell : line.newCell;
    return cell?.key === resolution.target?.key;
  });
  const targetLine = hunk.lines[targetIndex];
  if (targetLine) {
    return {
      file: resolution.file,
      hunkHeader: hunk.hunkHeader,
      hunkLines: hunk.lines,
      targetIndex,
      targetLine,
    };
  }
  return null;
}

export function buildReviewAttachmentSnapshot(
  input: BuildReviewAttachmentSnapshotInput,
): ReviewComposerAttachment | null {
  const comments: ReviewAttachment["comments"] = [];
  const sourceComments: ReviewDraftComment[] = [];

  const deletionView = selectedDeletionView(useReviewDraftStore.getState(), input.reviewDraftKey);
  for (const draftComment of input.comments) {
    if (draftComment.resolvedAt) continue;
    if (!canUseDeletionComment(draftComment, deletionView, input.diffFiles)) continue;
    const target = findTarget({
      comment: draftComment,
      diffFiles: input.diffFiles,
    });
    if (!target) {
      continue;
    }

    const targetLine = toContextLine(target.targetLine);
    if (!targetLine) {
      continue;
    }
    const targetCell =
      draftComment.side === "old" ? target.targetLine.oldCell : target.targetLine.newCell;
    if (!targetCell) continue;

    const contextStart = Math.max(0, target.targetIndex - CONTEXT_RADIUS);
    const contextEnd = Math.min(target.hunkLines.length, target.targetIndex + CONTEXT_RADIUS + 1);
    const lines = target.hunkLines
      .slice(contextStart, contextEnd)
      .map(toContextLine)
      .filter((line): line is ReviewAttachmentContextLine => line !== null);

    comments.push({
      filePath: target.file.path,
      side: draftComment.side,
      lineNumber: targetCell.lineNumber,
      body: draftComment.body,
      context: {
        hunkHeader: target.hunkHeader,
        targetLine,
        lines,
      },
    });
    sourceComments.push(draftComment);
  }

  if (comments.length === 0) {
    return null;
  }

  const attachment: ReviewAttachment = {
    type: "review",
    mimeType: "application/paseo-review",
    cwd: input.cwd,
    mode: input.mode,
    baseRef: normalizeBaseRef(input.baseRef) || null,
    comments,
  };

  const snapshot: ReviewComposerAttachment = {
    kind: "review",
    reviewDraftKey: input.reviewDraftKey,
    commentCount: comments.length,
    attachment,
  };
  sourceCommentsByAttachment.set(snapshot, sourceComments);
  return snapshot;
}

export function useReviewDraftComments(key: string): ReviewDraftComment[] {
  return useReviewDraftStore(
    (state) => visibleReviewComments(state, key) ?? EMPTY_REVIEW_DRAFT_COMMENTS,
  );
}

export function useClearReviewDraft(): ReviewDraftStoreActions["clearReview"] {
  return useReviewDraftStore((state) => state.clearReview);
}

export function addReviewDraftComment(input: {
  key: string;
  comment: ReviewDraftCommentInput;
}): ReviewDraftComment {
  return useReviewDraftStore.getState().addComment(input);
}

export function getReviewDraftComments(key: string): ReviewDraftComment[] | undefined {
  return visibleReviewComments(useReviewDraftStore.getState(), key);
}

export function resetReviewDraftStore(): void {
  useReviewDraftStore.setState({
    drafts: {},
    submissions: [],
    stagedRenames: undefined,
    legacyStagedDrafts: undefined,
    stagedDeletionViews: {},
  });
}

export function useReviewDraftCommentsForAttachment(input: {
  key: string;
  enabled: boolean;
}): ReviewDraftComment[] {
  return useReviewDraftStore((state) =>
    input.enabled
      ? (visibleReviewComments(state, input.key) ?? EMPTY_REVIEW_DRAFT_COMMENTS)
      : EMPTY_REVIEW_DRAFT_COMMENTS,
  );
}

export function useReviewCommentCount(key: string): number {
  return useReviewDraftStore((state) => visibleReviewComments(state, key)?.length ?? 0);
}

export function useReviewAttachmentSnapshot(input: {
  key: string;
  diffFiles: readonly ParsedDiffFile[];
  cwd: string;
  mode: ReviewDraftMode;
  baseRef?: string | null;
}): ReviewComposerAttachment | null {
  const comments = useReviewDraftComments(input.key);
  useEffect(() => {
    reconcileReviewDraftComments({ key: input.key, diffFiles: input.diffFiles });
  }, [comments, input.diffFiles, input.key]);
  return useMemo(
    () =>
      buildReviewAttachmentSnapshot({
        reviewDraftKey: input.key,
        cwd: input.cwd,
        mode: input.mode,
        baseRef: input.baseRef,
        comments,
        diffFiles: input.diffFiles,
      }),
    [comments, input.key, input.cwd, input.mode, input.baseRef, input.diffFiles],
  );
}

export function reconcileReviewDraftComments(input: {
  key: string;
  diffFiles: readonly ParsedDiffFile[];
}): void {
  useReviewDraftStore.setState((state) => {
    const current = state.drafts[input.key];
    if (!current) return state;
    let changed = false;
    const deletionView = selectedDeletionView(state, input.key);
    const projections = new Map<ReviewCommentVersion, ReviewCommentVersion>();
    const next = current.map((comment) => {
      if (!canUseDeletionComment(comment, deletionView, input.diffFiles)) return comment;
      const resolution = resolveReviewComment(comment, input.diffFiles);
      const target = resolution.target;
      const filePath = target?.filePath ?? comment.filePath;
      const lineNumber = target?.lineNumber ?? comment.lineNumber;
      if (
        comment.filePath === filePath &&
        comment.lineNumber === lineNumber &&
        comment.locationStatus === resolution.status
      ) {
        return comment;
      }
      changed = true;
      return projectReviewComment(
        comment,
        { filePath, lineNumber, locationStatus: resolution.status },
        projections,
      );
    });
    if (!changed) return state;
    return {
      drafts: { ...state.drafts, [input.key]: next },
      submissions: state.submissions.map((batch) => applyReviewProjections(batch, projections)),
    };
  });
}

function canUseDeletionComment(
  comment: StoredReviewComment,
  view: StagedDeletionView | undefined,
  diffs: readonly ParsedDiffFile[],
): boolean {
  if (!comment.stagedDeletion) return true;
  return (
    matchesDeletionBinding(view, comment.stagedDeletion) &&
    diffs.some(
      (diff) =>
        diff.path === comment.filePath &&
        completeStagedDeletion(diff) &&
        buildReviewDiffIdentity(diff) === comment.stagedDeletion?.diffIdentity,
    )
  );
}

function projectReviewComment(
  comment: ReviewDraftComment,
  location: Pick<ReviewDraftComment, "filePath" | "lineNumber" | "locationStatus">,
  projections: Map<ReviewCommentVersion, ReviewCommentVersion>,
): ReviewDraftComment {
  const version = comment.sentVersion;
  if (
    !version ||
    !matchesReviewCommentVersion(comment, version) ||
    (comment.filePath === location.filePath && comment.lineNumber === location.lineNumber)
  )
    return { ...comment, ...location };

  // Only a diff projection can advance these coordinates. User edits and rebinds clear the
  // marker, so they cannot inherit acknowledgement of the version that was actually sent.
  const relocated = { ...version, filePath: location.filePath, lineNumber: location.lineNumber };
  projections.set(version, relocated);
  return { ...comment, ...location, sentVersion: relocated };
}

function applyReviewProjections(
  batch: ReviewSubmission,
  projections: ReadonlyMap<ReviewCommentVersion, ReviewCommentVersion>,
): ReviewSubmission {
  if (batch.phase.kind !== "sending" || !projections.size) return batch;
  const versions = new Map(batch.versions);
  for (const [id, version] of versions) {
    const relocated = projections.get(version);
    if (relocated) versions.set(id, relocated);
  }
  return { ...batch, versions };
}

export function resolveReviewDraftComment(input: { key: string; id: string }): void {
  setCommentWithoutChangingVersion(input.key, input.id, (comment) => ({
    ...comment,
    resolvedAt: comment.resolvedAt ?? new Date().toISOString(),
  }));
}

export function restoreReviewDraftComment(input: { key: string; id: string }): void {
  setCommentWithoutChangingVersion(input.key, input.id, (comment) => ({
    ...comment,
    resolvedAt: null,
  }));
}

export function rebindReviewDraftComment(input: {
  key: string;
  id: string;
  anchor: ReviewCommentAnchor;
}): void {
  const { anchor } = input;
  setCommentWithoutChangingVersion(input.key, input.id, (comment) => {
    if (
      comment.stagedDeletion &&
      (anchor.diffIdentity !== comment.stagedDeletion.diffIdentity ||
        anchor.filePath !== comment.filePath ||
        anchor.side !== "old" ||
        anchor.lineType !== "remove")
    )
      return comment;
    const rebound = {
      ...comment,
      filePath: anchor.filePath,
      side: anchor.side,
      lineNumber: anchor.lineNumber,
      anchor,
      anchorStatus: "verified" as const,
      locationStatus: "located" as const,
      updatedAt: new Date().toISOString(),
      sentVersion: null,
    };
    rememberDeletionEditorAnchor(input.key, rebound);
    return rebound;
  });
}

export function selectReviewDraftSubmissionPhase(
  state: ReviewDraftStore,
  key: string,
): ReviewSubmissionPhase | undefined {
  const visible = visibleReviewComments(state, key);
  const batches = state.submissions.filter(
    (batch) => batch.key === key && visible?.some(({ id }) => batch.versions.has(id)),
  );
  return (batches.find((batch) => batch.phase.kind === "sending") ?? batches[0])?.phase;
}

export function beginReviewDraftSubmission(input: {
  key: string;
  comments: readonly ReviewDraftComment[];
  recipient: FeedbackRecipient;
}): string | null {
  const state = useReviewDraftStore.getState();
  const { key, comments, recipient } = input;
  const current = state.drafts[key];
  if (
    !current ||
    !comments.length ||
    selectReviewDraftSubmissionPhase(state, key)?.kind === "sending"
  )
    return null;

  const byId = new Map(visibleReviewComments(state, key)?.map((comment) => [comment.id, comment]));
  const versions = new Map<string, ReviewCommentVersion>();
  for (const sent of comments) {
    const comment = byId.get(sent.id);
    const version = buildReviewCommentVersion(sent);
    if (
      !comment ||
      comment.resolvedAt ||
      comment.createdAt !== sent.createdAt ||
      !matchesReviewCommentVersion(comment, version)
    )
      return null;
    versions.set(sent.id, version);
  }
  const id = generateMessageId();
  useReviewDraftStore.setState({
    drafts: {
      ...state.drafts,
      [key]: current.map((comment) => {
        const sentVersion = versions.get(comment.id);
        return sentVersion ? Object.assign({}, comment, { sentVersion }) : comment;
      }),
    },
    submissions: [
      ...state.submissions.filter((batch) => batch.key !== key || batch.phase.kind === "sending"),
      {
        id,
        key,
        versions,
        phase: { kind: "sending", recipient, commentCount: comments.length },
      },
    ],
  });
  return id;
}

export function settleReviewDraftSubmission(
  id: string,
  result: { kind: "accepted" } | Extract<ReviewSubmissionPhase, { kind: "failed" }>,
): void {
  useReviewDraftStore.setState((state) => {
    const batches = state.submissions.filter(
      (entry) => entry.id === id && entry.phase.kind === "sending",
    );
    if (!batches.length) return state;
    const drafts = { ...state.drafts };
    for (const batch of batches) {
      const current = drafts[batch.key] ?? EMPTY_REVIEW_DRAFT_COMMENTS;
      drafts[batch.key] = current.flatMap((comment) => {
        const version = batch.versions.get(comment.id);
        if (!version || comment.sentVersion !== version) return [comment];
        return result.kind === "accepted" &&
          !comment.resolvedAt &&
          matchesReviewCommentVersion(comment, version)
          ? []
          : [{ ...comment, sentVersion: null }];
      });
    }
    return {
      drafts,
      submissions: state.submissions.flatMap((entry) => {
        if (!batches.includes(entry)) return [entry];
        return result.kind === "failed" ? [{ ...entry, phase: result }] : [];
      }),
    };
  });
}

function removeSubmissionComments(
  submissions: ReviewSubmission[],
  key: string,
  id?: string,
): ReviewSubmission[] {
  return submissions.flatMap((batch) => {
    if (batch.key !== key) return [batch];
    if (id === undefined) return [];
    if (!batch.versions.has(id)) return [batch];
    const versions = new Map(batch.versions);
    versions.delete(id);
    return versions.size ? [{ ...batch, versions }] : [];
  });
}

function setCommentWithoutChangingVersion(
  key: string,
  id: string,
  update: (comment: StoredReviewComment) => StoredReviewComment,
): void {
  const store = useReviewDraftStore.getState();
  if (!visibleReviewComments(store, key)?.some((comment) => comment.id === id)) return;
  setReviewDraftComments(key, (comment) => (comment.id === id ? update(comment) : comment));
}

function setReviewDraftComments(
  key: string,
  update: (comment: StoredReviewComment) => StoredReviewComment,
): void {
  useReviewDraftStore.setState((state) => {
    const current = state.drafts[key];
    if (!current) return state;
    const next = current.map(update);
    if (next.every((comment, index) => comment === current[index])) return state;
    return { drafts: { ...state.drafts, [key]: next } };
  });
}

/** Acknowledgement can remove the original while the user still has an edit open. */
export function saveReviewDraftComment(input: {
  key: string;
  id: string | null;
  comment: Pick<ReviewDraftComment, "filePath" | "side" | "lineNumber" | "body" | "anchor">;
}): void {
  const store = useReviewDraftStore.getState();
  if (input.id && store.drafts[input.key]?.some((comment) => comment.id === input.id)) {
    store.updateComment({ key: input.key, id: input.id, updates: { body: input.comment.body } });
  } else {
    const { filePath, side, lineNumber, body, anchor } = input.comment;
    const editor = anchor && deletionEditorAnchors.get(anchor);
    const comment = {
      filePath,
      side,
      lineNumber,
      body,
      anchor,
      anchorStatus: anchor ? ("verified" as const) : ("pending" as const),
    };
    if (editor && editor.key === input.key && editor.id === input.id) {
      const restored = { ...createDraftComment(comment), stagedDeletion: editor.binding };
      rememberDeletionEditorAnchor(input.key, restored);
      useReviewDraftStore.setState((state) =>
        addCommentToState(state, { key: input.key, comment: restored }),
      );
    } else {
      store.addComment({ key: input.key, comment });
    }
  }
}

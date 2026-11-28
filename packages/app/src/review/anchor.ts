import type { ParsedDiffFile } from "@/git/use-diff-query";
import {
  buildNumberedDiffHunks,
  type NumberedDiffCell,
  type NumberedDiffHunk,
  type ReviewableDiffTarget,
} from "@/utils/diff-layout";
import type {
  ReviewAnchorLine,
  ReviewCommentAnchor,
  ReviewDraftComment,
  ReviewDraftLocationStatus,
  ReviewDraftSide,
} from "./state";

const ANCHOR_CONTEXT_RADIUS = 3;

export interface ReviewCommentResolution {
  status: ReviewDraftLocationStatus;
  file: ParsedDiffFile | null;
  target: ReviewableDiffTarget | null;
}

export function buildReviewDiffIdentity(file: ParsedDiffFile): string {
  const source = JSON.stringify({
    path: file.path,
    oldPath: file.oldPath ?? null,
    isNew: file.isNew,
    isDeleted: file.isDeleted,
    hunks: file.hunks.map((hunk) => ({
      oldStart: hunk.oldStart,
      oldCount: hunk.oldCount,
      newStart: hunk.newStart,
      newCount: hunk.newCount,
      lines: hunk.lines.map((line) => [line.type, line.content]),
    })),
  });
  return `fnv1a:${fnv1a(source)}`;
}

export function buildReviewCommentAnchor(
  file: ParsedDiffFile,
  input: Pick<ReviewDraftComment, "side" | "lineNumber">,
): ReviewCommentAnchor | null {
  const diffIdentity = buildReviewDiffIdentity(file);
  for (const hunk of buildNumberedDiffHunks(file)) {
    const sideCells = getSideCells(hunk, input.side);
    const cellIndex = sideCells.findIndex((cell) => cell.lineNumber === input.lineNumber);
    const cell = sideCells[cellIndex];
    if (!cell) continue;
    const anchor: ReviewCommentAnchor = {
      diffIdentity,
      filePath: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      side: input.side,
      lineNumber: cell.lineNumber,
      lineType: cell.lineType,
      content: cell.content,
      hunkHeader: cell.hunkHeader,
      before: sideCells
        .slice(Math.max(0, cellIndex - ANCHOR_CONTEXT_RADIUS), cellIndex)
        .map(toAnchorLine),
      after: sideCells
        .slice(cellIndex + 1, cellIndex + ANCHOR_CONTEXT_RADIUS + 1)
        .map(toAnchorLine),
    };
    return {
      ...anchor,
      sourceContextUnique:
        isCompleteReviewDiff(file) && findContextMatches(file, anchor).length === 1,
    };
  }
  return null;
}

export function resolveReviewComment(
  comment: ReviewDraftComment,
  diffFiles: readonly ParsedDiffFile[],
): ReviewCommentResolution {
  const file = findReviewFile(comment, diffFiles);
  if (!file || (file.status !== undefined && file.status !== "ok")) {
    return { status: "missing", file: null, target: null };
  }

  if (!comment.anchor) {
    const target = findTargetAtLine(file, comment.side, comment.lineNumber);
    return {
      status: target ? "legacy" : "missing",
      file,
      target,
    };
  }

  if (!isCompleteReviewDiff(file)) return { status: "missing", file, target: null };

  if (comment.anchor.diffIdentity === buildReviewDiffIdentity(file)) {
    const target = findTargetAtLine(file, comment.anchor.side, comment.anchor.lineNumber);
    if (target && matchesAnchorTarget(target, comment.anchor)) {
      return { status: "located", file, target };
    }
  }

  const candidates = findContextMatches(file, comment.anchor);
  // A surviving match can be a different copy of text already repeated in the source.
  if (candidates.length === 1 && comment.anchor.sourceContextUnique === true) {
    return { status: "located", file, target: candidates[0] };
  }
  return {
    status:
      candidates.length === 0 || comment.anchor.sourceContextUnique === undefined
        ? "missing"
        : "ambiguous",
    file,
    target: null,
  };
}

function isCompleteReviewDiff(file: ParsedDiffFile): boolean {
  if (file.status !== undefined && file.status !== "ok") return false;
  let additions = 0;
  let deletions = 0;
  for (const hunk of file.hunks) {
    let oldCount = 0;
    let newCount = 0;
    for (const { type } of hunk.lines) {
      if (type === "header") continue;
      if (type !== "add") oldCount++;
      if (type !== "remove") newCount++;
      if (type === "add") additions++;
      if (type === "remove") deletions++;
    }
    if (oldCount !== hunk.oldCount || newCount !== hunk.newCount) return false;
  }
  return additions === file.additions && deletions === file.deletions;
}

export function isReviewCommentUnlocated(comment: ReviewDraftComment): boolean {
  return comment.locationStatus === "missing" || comment.locationStatus === "ambiguous";
}

function findReviewFile(
  comment: ReviewDraftComment,
  diffFiles: readonly ParsedDiffFile[],
): ParsedDiffFile | null {
  const matches = diffFiles.filter(
    (file) =>
      file.path === comment.filePath || (comment.anchor && file.oldPath === comment.filePath),
  );
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function findTargetAtLine(
  file: ParsedDiffFile,
  side: ReviewDraftSide,
  lineNumber: number,
): ReviewableDiffTarget | null {
  for (const hunk of buildNumberedDiffHunks(file)) {
    const cell = getSideCells(hunk, side).find((candidate) => candidate.lineNumber === lineNumber);
    if (cell) return toTarget(cell);
  }
  return null;
}

function findContextMatches(
  file: ParsedDiffFile,
  anchor: ReviewCommentAnchor,
): ReviewableDiffTarget[] {
  const matches: ReviewableDiffTarget[] = [];
  for (const hunk of buildNumberedDiffHunks(file)) {
    const cells = getSideCells(hunk, anchor.side);
    for (const [index, cell] of cells.entries()) {
      if (!matchesAnchorTarget(cell, anchor)) continue;
      if (
        matchesContextSubsequence(cells, index, anchor.before, "before") &&
        matchesContextSubsequence(cells, index, anchor.after, "after")
      ) {
        matches.push(toTarget(cell));
      }
    }
  }
  return matches;
}

function getSideCells(hunk: NumberedDiffHunk, side: ReviewDraftSide): NumberedDiffCell[] {
  return hunk.lines.flatMap((line) => {
    const cell = side === "old" ? line.oldCell : line.newCell;
    return cell ? [cell] : [];
  });
}

function matchesAnchorTarget(cell: ReviewableDiffTarget, anchor: ReviewCommentAnchor): boolean {
  return cell.lineType === anchor.lineType && cell.content === anchor.content;
}

function matchesContextSubsequence(
  cells: readonly NumberedDiffCell[],
  targetIndex: number,
  context: readonly ReviewAnchorLine[],
  direction: "before" | "after",
): boolean {
  if (context.length === 0) return true;
  let contextIndex = direction === "before" ? context.length - 1 : 0;
  let cellIndex = direction === "before" ? targetIndex - 1 : targetIndex + 1;
  const step = direction === "before" ? -1 : 1;
  const limit = ANCHOR_CONTEXT_RADIUS + context.length;
  let inspected = 0;
  while (contextIndex >= 0 && contextIndex < context.length && inspected < limit) {
    const cell = cells[cellIndex];
    if (!cell) return false;
    const expected = context[contextIndex];
    if (cell.lineType === expected?.type && cell.content === expected.content) {
      contextIndex += step;
    }
    cellIndex += step;
    inspected += 1;
  }
  return contextIndex < 0 || contextIndex >= context.length;
}

function toAnchorLine(cell: NumberedDiffCell): ReviewAnchorLine {
  return { type: cell.lineType, content: cell.content };
}

function toTarget(cell: NumberedDiffCell): ReviewableDiffTarget {
  return {
    key: cell.key,
    filePath: cell.filePath,
    hunkHeader: cell.hunkHeader,
    hunkIndex: cell.hunkIndex,
    lineIndex: cell.lineIndex,
    oldLineNumber: cell.oldLineNumber,
    newLineNumber: cell.newLineNumber,
    side: cell.side,
    lineNumber: cell.lineNumber,
    lineType: cell.lineType,
    content: cell.content,
  };
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

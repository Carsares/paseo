import { z } from "zod";
import {
  MentionAttachmentMetadataSchema,
  MentionIdentitySchema,
  type MentionAttachmentMetadata,
  type MentionCandidate,
  type MentionDeliveryPolicy,
  type MentionIdentity,
} from "@getpaseo/protocol/entity-mentions";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type {
  ComposerAttachment,
  MentionTargetComposerAttachment,
  MentionTokenRange,
  UserComposerAttachment,
} from "@/attachments/types";
import type { FileMentionRange } from "@/utils/file-mention-autocomplete";

export const MentionTokenRangeSchema = z
  .strictObject({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  })
  .refine((range) => range.end > range.start, {
    message: "Mention range end must be greater than start",
  });

export const MentionTargetComposerAttachmentSchema = z.strictObject({
  kind: z.literal("mention_target"),
  id: z.string().min(1),
  mention: MentionAttachmentMetadataSchema,
  identities: z.array(MentionIdentitySchema),
  ranges: z.array(MentionTokenRangeSchema),
});

export type MentionQueryRoute =
  | { kind: "file_only"; fileQuery: string }
  | { kind: "combined"; entityQuery: string; fileQuery: string };

const FILE_PREFIX_PATTERN = /^file:/i;
const MENTION_TRAILING_BOUNDARY = /[\s,.;:!?()[\]{}"'<>，。；：！？、（）【】《》「」]/;

let nextMentionAttachmentSeq = 0;

export function routeMentionQuery(input: {
  query: string;
  supportsEntityMentions: boolean;
}): MentionQueryRoute {
  if (!input.supportsEntityMentions) {
    return { kind: "file_only", fileQuery: input.query };
  }
  if (FILE_PREFIX_PATTERN.test(input.query)) {
    return { kind: "file_only", fileQuery: input.query.slice(5) };
  }
  if (input.query.includes("/")) {
    return { kind: "file_only", fileQuery: input.query };
  }
  return {
    kind: "combined",
    entityQuery: input.query,
    fileQuery: input.query,
  };
}

export function formatMentionDeliveryPolicy(
  policy: MentionDeliveryPolicy | undefined,
): string | undefined {
  switch (policy) {
    case "always_confirm":
      return "Always confirm";
    case "group_or_external_confirm":
      return "Confirm group/external";
    case "preview_only":
      return "Preview only";
    default:
      return undefined;
  }
}

export function formatMentionIdentity(identity: MentionIdentity | undefined): string | undefined {
  switch (identity) {
    case "user":
      return "User";
    case "bot":
      return "Bot";
    default:
      return undefined;
  }
}

export function formatMentionTargetSubtitle(
  mention: Pick<MentionAttachmentMetadata, "channel" | "identity">,
): string {
  const identityLabel = formatMentionIdentity(mention.identity);
  return identityLabel ? `${mention.channel} · ${identityLabel}` : mention.channel;
}

function normalizeCandidateIdentities(
  candidate: Pick<MentionCandidate, "identities" | "identity">,
): MentionIdentity[] {
  const unique: MentionIdentity[] = [];
  for (const identity of candidate.identities) {
    if (!unique.includes(identity)) {
      unique.push(identity);
    }
  }
  if (candidate.identity && !unique.includes(candidate.identity)) {
    unique.push(candidate.identity);
  }
  return unique;
}

function resolveInitialMentionIdentity(
  candidate: Pick<MentionCandidate, "identities" | "identity">,
  identities: readonly MentionIdentity[],
): MentionIdentity | undefined {
  if (candidate.identity && (identities.length === 0 || identities.includes(candidate.identity))) {
    return candidate.identity;
  }
  return identities[0];
}

function pickMentionMetadata(
  candidate: MentionCandidate,
  identity: MentionIdentity | undefined,
): MentionAttachmentMetadata {
  return {
    contactId: candidate.contactId,
    displayName: candidate.displayName,
    channel: candidate.channel,
    targetType: candidate.targetType,
    pluginId: candidate.pluginId,
    operator: candidate.operator,
    ...(identity ? { identity } : {}),
    ...(candidate.subtitle !== undefined ? { subtitle: candidate.subtitle } : {}),
    ...(candidate.deliveryPolicy !== undefined ? { deliveryPolicy: candidate.deliveryPolicy } : {}),
    ...(candidate.metadata !== undefined ? { metadata: { ...candidate.metadata } } : {}),
  };
}

function rangesOverlap(a: MentionTokenRange, b: MentionTokenRange): boolean {
  return a.start < b.end && a.end > b.start;
}

function normalizeMentionRanges(ranges: readonly MentionTokenRange[]): MentionTokenRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const result: MentionTokenRange[] = [];
  for (const range of sorted) {
    if (range.start < 0 || range.end <= range.start) continue;
    const prev = result[result.length - 1];
    if (prev && rangesOverlap(prev, range)) continue;
    result.push({ start: range.start, end: range.end });
  }
  return result;
}

function areRangesEqual(
  left: readonly MentionTokenRange[],
  right: readonly MentionTokenRange[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i]!.start !== right[i]!.start || left[i]!.end !== right[i]!.end) {
      return false;
    }
  }
  return true;
}

export function hasValidMentionTokenAt(
  text: string,
  range: MentionTokenRange,
  displayName: string,
): boolean {
  if (!displayName) return false;
  if (
    range.start < 0 ||
    range.end > text.length ||
    range.end - range.start !== displayName.length + 1
  ) {
    return false;
  }
  return text.slice(range.start, range.end) === `@${displayName}`;
}

export function createMentionTargetAttachment(
  candidate: MentionCandidate,
  ranges: readonly MentionTokenRange[],
  id?: string,
): MentionTargetComposerAttachment {
  const identities = normalizeCandidateIdentities(candidate);
  const identity = resolveInitialMentionIdentity(candidate, identities);
  return {
    kind: "mention_target",
    id: id ?? `mention:${candidate.pluginId}:${candidate.contactId}:${++nextMentionAttachmentSeq}`,
    mention: pickMentionMetadata(candidate, identity),
    identities,
    ranges: normalizeMentionRanges(ranges),
  };
}

export function applyEntityMentionSelection(input: {
  text: string;
  mention: FileMentionRange;
  displayName: string;
}): { text: string; insertedRange: MentionTokenRange } {
  const before = input.text.slice(0, input.mention.start);
  const after = input.text.slice(input.mention.end);
  const token = `@${input.displayName}`;
  return {
    text: `${before}${token} ${after}`,
    insertedRange: {
      start: input.mention.start,
      end: input.mention.start + token.length,
    },
  };
}

export function applyEntityMentionReplacement(input: {
  text: string;
  mention: FileMentionRange;
  displayName: string;
}): string {
  return applyEntityMentionSelection(input).text;
}

export function appendMentionTargetAttachment(
  current: readonly UserComposerAttachment[],
  candidate: MentionCandidate,
  range: MentionTokenRange,
  id?: string,
): UserComposerAttachment[] {
  const identities = normalizeCandidateIdentities(candidate);
  const cleaned: UserComposerAttachment[] = [];
  let matchedIndex = -1;

  for (const attachment of current) {
    if (attachment.kind !== "mention_target") {
      cleaned.push(attachment);
      continue;
    }
    if (
      attachment.mention.pluginId === candidate.pluginId &&
      attachment.mention.contactId === candidate.contactId
    ) {
      matchedIndex = cleaned.length;
      cleaned.push(attachment);
      continue;
    }
    const nonOverlapping = attachment.ranges.filter((existing) => !rangesOverlap(existing, range));
    if (nonOverlapping.length === 0) {
      continue;
    }
    cleaned.push(
      nonOverlapping.length === attachment.ranges.length
        ? attachment
        : { ...attachment, ranges: nonOverlapping },
    );
  }

  if (matchedIndex >= 0) {
    const existing = cleaned[matchedIndex] as MentionTargetComposerAttachment;
    const preservedIdentity =
      existing.mention.identity &&
      (identities.length === 0 || identities.includes(existing.mention.identity))
        ? existing.mention.identity
        : resolveInitialMentionIdentity(candidate, identities);
    cleaned[matchedIndex] = {
      kind: "mention_target",
      id: existing.id,
      mention: pickMentionMetadata(candidate, preservedIdentity),
      identities,
      ranges: normalizeMentionRanges([...existing.ranges, range]),
    };
    return cleaned;
  }

  return [...cleaned, createMentionTargetAttachment(candidate, [range], id)];
}

export function cycleMentionTargetIdentity(
  current: readonly UserComposerAttachment[],
  attachmentId: string,
): UserComposerAttachment[] {
  let changed = false;
  const next = current.map((attachment) => {
    if (attachment.kind !== "mention_target" || attachment.id !== attachmentId) {
      return attachment;
    }
    if (attachment.identities.length <= 1) {
      return attachment;
    }
    const currentIndex = attachment.mention.identity
      ? attachment.identities.indexOf(attachment.mention.identity)
      : -1;
    const nextIdentity = attachment.identities[(currentIndex + 1) % attachment.identities.length]!;
    if (nextIdentity === attachment.mention.identity) {
      return attachment;
    }
    changed = true;
    return {
      ...attachment,
      mention: {
        ...attachment.mention,
        identity: nextIdentity,
      },
    };
  });
  return changed ? next : [...current];
}

export interface TextSelectionRange {
  start: number;
  end: number;
}

interface TextEditSpan {
  start: number;
  endPrev: number;
  delta: number;
}

function normalizeSelectionRange(
  selection: TextSelectionRange | undefined,
  maxLength: number,
): TextSelectionRange | null {
  if (!selection) return null;
  if (!Number.isFinite(selection.start) || !Number.isFinite(selection.end)) {
    return null;
  }
  const rawStart = Math.trunc(selection.start);
  const rawEnd = Math.trunc(selection.end);
  if (rawStart < 0 || rawEnd < 0 || rawStart > maxLength || rawEnd > maxLength) {
    return null;
  }
  return rawStart <= rawEnd ? { start: rawStart, end: rawEnd } : { start: rawEnd, end: rawStart };
}

interface TextEditBounds {
  prevLength: number;
  nextLength: number;
  delta: number;
  maxPrefix: number;
  maxSuffix: number;
}

function resolveSpanWithCursor(
  bounds: TextEditBounds,
  cursorIndex: number,
  prevSelection: TextSelectionRange | undefined,
): TextEditSpan | null {
  if (!Number.isFinite(cursorIndex) || cursorIndex < 0 || cursorIndex > bounds.nextLength) {
    return null;
  }
  const endNext = Math.trunc(cursorIndex);
  const suffix = bounds.nextLength - endNext;
  const endPrev = bounds.prevLength - suffix;
  if (endPrev < 0 || endPrev > bounds.prevLength || suffix > bounds.maxSuffix) {
    return null;
  }

  if (prevSelection && prevSelection.start < prevSelection.end) {
    const selSuffix = bounds.prevLength - prevSelection.end;
    if (
      prevSelection.end + bounds.delta === endNext &&
      prevSelection.start <= bounds.maxPrefix &&
      selSuffix <= bounds.maxSuffix &&
      prevSelection.start <= endNext
    ) {
      return { start: prevSelection.start, endPrev: prevSelection.end, delta: bounds.delta };
    }
  }

  const start = Math.min(bounds.maxPrefix, endPrev, endNext);
  return { start, endPrev, delta: bounds.delta };
}

function resolveSpanFromPrevSelection(
  bounds: TextEditBounds,
  prevSelection: TextSelectionRange,
): TextEditSpan | null {
  const { start: selStart, end: selEnd } = prevSelection;
  if (selStart < selEnd) {
    const impliedEndNext = selEnd + bounds.delta;
    const isConsistent =
      impliedEndNext >= selStart &&
      impliedEndNext <= bounds.nextLength &&
      selStart <= bounds.maxPrefix &&
      bounds.prevLength - selEnd <= bounds.maxSuffix;
    return isConsistent ? { start: selStart, endPrev: selEnd, delta: bounds.delta } : null;
  }

  if (bounds.delta > 0) {
    const isConsistent =
      selStart <= bounds.maxPrefix && bounds.prevLength - selStart <= bounds.maxSuffix;
    return isConsistent ? { start: selStart, endPrev: selStart, delta: bounds.delta } : null;
  }

  if (bounds.delta >= 0) {
    return null;
  }

  const backspaceStart = selStart + bounds.delta;
  const canBackspace =
    backspaceStart >= 0 &&
    backspaceStart <= bounds.maxPrefix &&
    bounds.prevLength - selStart <= bounds.maxSuffix;
  const forwardEndPrev = selStart - bounds.delta;
  const canForwardDelete =
    forwardEndPrev <= bounds.prevLength &&
    selStart <= bounds.maxPrefix &&
    bounds.nextLength - selStart <= bounds.maxSuffix;
  if (canBackspace && canForwardDelete) {
    return { start: backspaceStart, endPrev: forwardEndPrev, delta: bounds.delta };
  }
  if (canBackspace) {
    return { start: backspaceStart, endPrev: selStart, delta: bounds.delta };
  }
  if (canForwardDelete) {
    return { start: selStart, endPrev: forwardEndPrev, delta: bounds.delta };
  }
  return null;
}

function resolveTextEditSpan(
  prevText: string,
  nextText: string,
  cursorIndex?: number,
  prevSelection?: TextSelectionRange,
): TextEditSpan | null {
  const delta = nextText.length - prevText.length;
  const minLen = Math.min(prevText.length, nextText.length);

  let maxPrefix = 0;
  while (maxPrefix < minLen && prevText[maxPrefix] === nextText[maxPrefix]) {
    maxPrefix += 1;
  }

  let maxSuffix = 0;
  while (
    maxSuffix < minLen &&
    prevText[prevText.length - 1 - maxSuffix] === nextText[nextText.length - 1 - maxSuffix]
  ) {
    maxSuffix += 1;
  }

  let normalizedPrevSelection: TextSelectionRange | undefined;
  if (prevSelection !== undefined) {
    const normalized = normalizeSelectionRange(prevSelection, prevText.length);
    if (!normalized) {
      return null;
    }
    normalizedPrevSelection = normalized;
  }

  const bounds: TextEditBounds = {
    prevLength: prevText.length,
    nextLength: nextText.length,
    delta,
    maxPrefix,
    maxSuffix,
  };

  if (cursorIndex !== undefined) {
    return resolveSpanWithCursor(bounds, cursorIndex, normalizedPrevSelection);
  }
  if (normalizedPrevSelection) {
    return resolveSpanFromPrevSelection(bounds, normalizedPrevSelection);
  }

  // When cursor and pre-edit selection are both unknown and prefix + suffix > minLen
  // (e.g. inserting or deleting one of two identical tokens), widen across the entire
  // ambiguous region so ambiguous bindings invalidate conservatively.
  if (maxPrefix + maxSuffix > minLen) {
    return {
      start: minLen - maxSuffix,
      endPrev: prevText.length - (minLen - maxPrefix),
      delta,
    };
  }

  return {
    start: maxPrefix,
    endPrev: prevText.length - maxSuffix,
    delta,
  };
}

function stripRangeFromText(
  text: string,
  range: MentionTokenRange,
): { text: string; removeStart: number; removeEnd: number } {
  let removeStart = range.start;
  let removeEnd = range.end;
  if (removeEnd < text.length && text[removeEnd] === " ") {
    removeEnd += 1;
  } else if (
    removeStart > 0 &&
    text[removeStart - 1] === " " &&
    (removeEnd === text.length || MENTION_TRAILING_BOUNDARY.test(text[removeEnd]!))
  ) {
    removeStart -= 1;
  }
  return {
    text: `${text.slice(0, removeStart)}${text.slice(removeEnd)}`,
    removeStart,
    removeEnd,
  };
}

function shiftRangesAfterRemoval(
  ranges: readonly MentionTokenRange[],
  removeStart: number,
  removeEnd: number,
): MentionTokenRange[] {
  const delta = removeStart - removeEnd;
  const shifted: MentionTokenRange[] = [];
  for (const range of ranges) {
    if (range.end <= removeStart) {
      shifted.push(range);
    } else if (range.start >= removeEnd) {
      shifted.push({ start: range.start + delta, end: range.end + delta });
    }
  }
  return shifted;
}

export function removeMentionTargetChip<T extends ComposerAttachment>(input: {
  text: string;
  attachments: readonly T[];
  chipId: string;
  selection?: TextSelectionRange;
}): { text: string; attachments: T[]; selection?: TextSelectionRange } {
  const target = input.attachments.find(
    (attachment): attachment is T & MentionTargetComposerAttachment =>
      attachment.kind === "mention_target" && attachment.id === input.chipId,
  );
  if (!target) {
    return { text: input.text, attachments: input.attachments as T[], selection: input.selection };
  }

  let nextText = input.text;
  let selection = input.selection;
  const removals: Array<{ removeStart: number; removeEnd: number }> = [];
  const descendingRanges = [...target.ranges].sort((a, b) => b.start - a.start);

  for (const range of descendingRanges) {
    if (!hasValidMentionTokenAt(nextText, range, target.mention.displayName)) {
      continue;
    }
    const stripped = stripRangeFromText(nextText, range);
    nextText = stripped.text;
    removals.push({ removeStart: stripped.removeStart, removeEnd: stripped.removeEnd });
    if (selection) {
      const adjust = (position: number) =>
        position - Math.max(0, Math.min(position, stripped.removeEnd) - stripped.removeStart);
      selection = { start: adjust(selection.start), end: adjust(selection.end) };
    }
  }

  const nextAttachments: T[] = [];
  for (const attachment of input.attachments) {
    if (attachment.kind !== "mention_target") {
      nextAttachments.push(attachment);
      continue;
    }
    if (attachment.id === input.chipId) {
      continue;
    }
    let ranges = attachment.ranges;
    for (const removal of removals) {
      ranges = shiftRangesAfterRemoval(ranges, removal.removeStart, removal.removeEnd);
    }
    const validRanges = ranges.filter((range) =>
      hasValidMentionTokenAt(nextText, range, attachment.mention.displayName),
    );
    if (validRanges.length === 0) {
      continue;
    }
    nextAttachments.push(
      areRangesEqual(validRanges, attachment.ranges)
        ? attachment
        : ({ ...attachment, ranges: validRanges } as T),
    );
  }

  return { text: nextText, attachments: nextAttachments, selection };
}

export function syncMentionAttachmentsWithTextEdit<T extends ComposerAttachment>(input: {
  prevText: string;
  nextText: string;
  attachments: readonly T[];
  cursorIndex?: number;
  prevSelection?: TextSelectionRange;
}): T[] {
  if (!input.attachments.some((attachment) => attachment.kind === "mention_target")) {
    return input.attachments as T[];
  }
  if (input.prevText === input.nextText) {
    return reconcileMentionAttachmentsWithText(input.nextText, input.attachments);
  }

  const edit = resolveTextEditSpan(
    input.prevText,
    input.nextText,
    input.cursorIndex,
    input.prevSelection,
  );
  if (!edit) {
    const nonMentions = input.attachments.filter(
      (attachment) => attachment.kind !== "mention_target",
    );
    return nonMentions.length === input.attachments.length
      ? (input.attachments as T[])
      : nonMentions;
  }
  const claimedRanges: MentionTokenRange[] = [];
  let changed = false;
  const nextAttachments: T[] = [];

  for (const attachment of input.attachments) {
    if (attachment.kind !== "mention_target") {
      nextAttachments.push(attachment);
      continue;
    }
    const nextRanges: MentionTokenRange[] = [];
    for (const range of attachment.ranges) {
      let candidate: MentionTokenRange | null = null;
      if (range.end <= edit.start) {
        candidate = range;
      } else if (range.start >= edit.endPrev) {
        candidate = { start: range.start + edit.delta, end: range.end + edit.delta };
      }
      if (
        candidate &&
        hasValidMentionTokenAt(input.nextText, candidate, attachment.mention.displayName) &&
        !claimedRanges.some((claimed) => rangesOverlap(claimed, candidate))
      ) {
        claimedRanges.push(candidate);
        nextRanges.push(candidate);
      }
    }
    if (nextRanges.length === 0) {
      changed = true;
      continue;
    }
    if (areRangesEqual(nextRanges, attachment.ranges)) {
      nextAttachments.push(attachment);
    } else {
      changed = true;
      nextAttachments.push({ ...attachment, ranges: nextRanges } as T);
    }
  }

  return changed ? nextAttachments : (input.attachments as T[]);
}

export function reconcileMentionAttachmentsWithText<T extends ComposerAttachment>(
  text: string,
  attachments: readonly T[],
): T[] {
  if (!attachments.some((attachment) => attachment.kind === "mention_target")) {
    return attachments as T[];
  }

  const claimedRanges: MentionTokenRange[] = [];
  let changed = false;
  const kept: T[] = [];

  for (const attachment of attachments) {
    if (attachment.kind !== "mention_target") {
      kept.push(attachment);
      continue;
    }
    const validRanges: MentionTokenRange[] = [];
    for (const range of normalizeMentionRanges(attachment.ranges)) {
      if (
        hasValidMentionTokenAt(text, range, attachment.mention.displayName) &&
        !claimedRanges.some((claimed) => rangesOverlap(claimed, range))
      ) {
        claimedRanges.push(range);
        validRanges.push(range);
      }
    }
    if (validRanges.length === 0) {
      changed = true;
      continue;
    }
    if (areRangesEqual(validRanges, attachment.ranges)) {
      kept.push(attachment);
    } else {
      changed = true;
      kept.push({ ...attachment, ranges: validRanges } as T);
    }
  }

  return changed ? kept : (attachments as T[]);
}

export function shiftMentionAttachmentRanges<T extends ComposerAttachment>(
  attachments: readonly T[],
  offset: number,
  maxLength?: number,
): T[] {
  if (offset === 0 || !attachments.some((attachment) => attachment.kind === "mention_target")) {
    return attachments as T[];
  }
  return attachments.map((attachment) => {
    if (attachment.kind !== "mention_target") {
      return attachment;
    }
    const ranges = attachment.ranges
      .map((range) => ({
        start: range.start + offset,
        end: range.end + offset,
      }))
      .filter(
        (range) =>
          range.start >= 0 &&
          range.end > range.start &&
          (maxLength === undefined || range.end <= maxLength),
      );
    return { ...attachment, ranges } as T;
  });
}

export function normalizeTextAndMentionAttachments<T extends ComposerAttachment>(input: {
  text: string;
  attachments: readonly T[];
}): { text: string; attachments: T[] } {
  const trimmedStart = input.text.trimStart();
  const leadingTrim = input.text.length - trimmedStart.length;
  const normalizedText = trimmedStart.trimEnd();
  const reconciledOriginal = reconcileMentionAttachmentsWithText(input.text, input.attachments);
  if (
    leadingTrim === 0 ||
    !reconciledOriginal.some((attachment) => attachment.kind === "mention_target")
  ) {
    return {
      text: normalizedText,
      attachments:
        normalizedText === input.text
          ? reconciledOriginal
          : reconcileMentionAttachmentsWithText(normalizedText, reconciledOriginal),
    };
  }
  const shifted = shiftMentionAttachmentRanges(
    reconciledOriginal,
    -leadingTrim,
    normalizedText.length,
  );
  return {
    text: normalizedText,
    attachments: reconcileMentionAttachmentsWithText(normalizedText, shifted),
  };
}

export function reconcileBurstPartMentions<
  A extends ComposerAttachment,
  P extends { text: string; attachments: A[] },
>(part: P): P {
  const reconciled = reconcileMentionAttachmentsWithText(part.text, part.attachments);
  return reconciled === part.attachments ? part : { ...part, attachments: reconciled };
}

export function reconcileBurstSegmentsMentions<
  A extends ComposerAttachment,
  P extends { text: string; attachments: A[] },
>(segments: readonly P[]): P[] {
  let changed = false;
  const next = segments.map((segment) => {
    const reconciled = reconcileBurstPartMentions(segment);
    if (reconciled !== segment) changed = true;
    return reconciled;
  });
  return changed ? next : (segments as P[]);
}

export function describeMentionTargetAttachment(
  attachment: MentionTargetComposerAttachment,
): string {
  return `@${attachment.mention.displayName}`;
}

export function mentionTargetAttachmentToAgentAttachment(
  attachment: MentionTargetComposerAttachment,
): Extract<AgentAttachment, { type: "text" }> {
  const { mention } = attachment;
  const summaryParts = [
    `Mention target: @${mention.displayName}`,
    `channel=${mention.channel}`,
    `type=${mention.targetType}`,
    `plugin=${mention.pluginId}`,
    `operator=${mention.operator}`,
    `contactId=${mention.contactId}`,
    ...(mention.identity ? [`identity=${mention.identity}`] : []),
    ...(mention.deliveryPolicy ? [`deliveryPolicy=${mention.deliveryPolicy}`] : []),
    ...(mention.subtitle ? [`subtitle=${mention.subtitle}`] : []),
  ];
  return {
    type: "text",
    mimeType: "text/plain",
    title: `@${mention.displayName}`,
    text: summaryParts.join(" | "),
    mention: {
      contactId: mention.contactId,
      displayName: mention.displayName,
      channel: mention.channel,
      targetType: mention.targetType,
      pluginId: mention.pluginId,
      operator: mention.operator,
      ...(mention.identity ? { identity: mention.identity } : {}),
      ...(mention.subtitle !== undefined ? { subtitle: mention.subtitle } : {}),
      ...(mention.deliveryPolicy !== undefined ? { deliveryPolicy: mention.deliveryPolicy } : {}),
      ...(mention.metadata !== undefined ? { metadata: { ...mention.metadata } } : {}),
    },
  };
}

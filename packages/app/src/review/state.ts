import { z } from "zod";

export type ReviewDraftMode = "uncommitted" | "base" | "all";
export type ReviewDraftSide = "old" | "new";
export type ReviewAnchorLineType = "add" | "remove" | "context";
export type ReviewDraftLocationStatus = "located" | "legacy" | "missing" | "ambiguous";

export interface ReviewAnchorLine {
  type: ReviewAnchorLineType;
  content: string;
}

export interface ReviewCommentAnchor {
  diffIdentity: string;
  filePath: string;
  oldPath?: string;
  side: ReviewDraftSide;
  lineNumber: number;
  lineType: ReviewAnchorLineType;
  content: string;
  hunkHeader: string;
  before: ReviewAnchorLine[];
  after: ReviewAnchorLine[];
  sourceContextUnique?: boolean;
}

export interface ReviewCommentVersion {
  body: string;
  updatedAt: string;
  filePath?: string;
  side?: ReviewDraftSide;
  lineNumber?: number;
  diffIdentity?: string;
}

export interface ReviewDraftComment {
  id: string;
  filePath: string;
  side: ReviewDraftSide;
  lineNumber: number;
  body: string;
  createdAt: string;
  updatedAt: string;
  anchor?: ReviewCommentAnchor | null;
  anchorStatus?: "pending" | "verified";
  locationStatus?: ReviewDraftLocationStatus;
  resolvedAt?: string | null;
  sentVersion?: ReviewCommentVersion | null;
}

export interface ReviewDraftStoreState {
  drafts: Record<string, ReviewDraftComment[]>;
  stagedRenames?: Record<string, StagedReviewRenameHistory>;
  legacyStagedDrafts?: Record<string, ReviewDraftComment[]>;
}

export interface StagedReviewRenameHistory {
  headSha: string;
  branch: string | null;
  files: { origin: string; path: string }[];
}

export interface SerializedReviewDraftState extends ReviewDraftStoreState {
  activeModesByScope?: Record<string, ReviewDraftMode>;
}

const IsoDateTimeSchema = z.string().datetime({ offset: true });
const ReviewAnchorLineSchema = z.strictObject({
  type: z.enum(["add", "remove", "context"]),
  content: z.string(),
});
const ReviewCommentAnchorSchema = z.strictObject({
  diffIdentity: z.string(),
  filePath: z.string(),
  oldPath: z.string().optional(),
  side: z.enum(["old", "new"]),
  lineNumber: z.number().int().positive(),
  lineType: z.enum(["add", "remove", "context"]),
  content: z.string(),
  hunkHeader: z.string(),
  before: z.array(ReviewAnchorLineSchema),
  after: z.array(ReviewAnchorLineSchema),
  sourceContextUnique: z.boolean().optional(),
});
const ReviewCommentVersionSchema = z.strictObject({
  body: z.string(),
  updatedAt: IsoDateTimeSchema,
  filePath: z.string().optional(),
  side: z.enum(["old", "new"]).optional(),
  lineNumber: z.number().int().positive().optional(),
  diffIdentity: z.string().optional(),
});
export const ReviewDraftCommentSchema: z.ZodType<ReviewDraftComment> = z.strictObject({
  id: z.string(),
  filePath: z.string(),
  side: z.enum(["old", "new"]),
  lineNumber: z.number().int().positive(),
  body: z.string(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  anchor: ReviewCommentAnchorSchema.nullable().optional(),
  anchorStatus: z.enum(["pending", "verified"]).optional(),
  locationStatus: z.enum(["located", "legacy", "missing", "ambiguous"]).optional(),
  resolvedAt: IsoDateTimeSchema.nullable().optional(),
  sentVersion: ReviewCommentVersionSchema.nullable().optional(),
});

export const SerializedReviewDraftStateSchema: z.ZodType<SerializedReviewDraftState> =
  z.strictObject({
    drafts: z.record(z.string(), z.array(ReviewDraftCommentSchema)),
    legacyStagedDrafts: z.record(z.string(), z.array(ReviewDraftCommentSchema)).optional(),
    stagedRenames: z
      .record(
        z.string(),
        z.strictObject({
          headSha: z.string(),
          branch: z.string().nullable(),
          files: z.array(
            z.strictObject({
              origin: z.string(),
              path: z.string(),
            }),
          ),
        }),
      )
      .optional(),
    // COMPAT(reviewDraftModes): v1 persisted this field; v2 discards it during migration.
    activeModesByScope: z.record(z.string(), z.enum(["uncommitted", "base"])).optional(),
  });

export function addCommentToState(
  state: ReviewDraftStoreState,
  input: { key: string; comment: ReviewDraftComment },
): ReviewDraftStoreState {
  return {
    ...state,
    drafts: {
      ...state.drafts,
      [input.key]: [...(state.drafts[input.key] ?? []), input.comment],
    },
  };
}

export function updateCommentInState(
  state: ReviewDraftStoreState,
  input: {
    key: string;
    id: string;
    updates: ReviewDraftCommentUpdates;
    updatedAt: string;
  },
): ReviewDraftStoreState {
  const comments = state.drafts[input.key] ?? [];
  if (!comments.some((comment) => comment.id === input.id)) {
    return state;
  }
  return {
    ...state,
    drafts: {
      ...state.drafts,
      [input.key]: comments.map((comment) =>
        applyCommentUpdates(comment, input.id, input.updates, input.updatedAt),
      ),
    },
  };
}

export type ReviewDraftCommentUpdates = Partial<
  Pick<
    ReviewDraftComment,
    | "body"
    | "filePath"
    | "side"
    | "lineNumber"
    | "anchor"
    | "anchorStatus"
    | "locationStatus"
    | "resolvedAt"
    | "sentVersion"
  >
> & {
  anchor?: ReviewCommentAnchor | null;
  resolvedAt?: string | null;
  sentVersion?: ReviewCommentVersion | null;
};

export function deleteCommentFromState(
  state: ReviewDraftStoreState,
  input: { key: string; id: string },
): ReviewDraftStoreState {
  const comments = state.drafts[input.key] ?? [];
  if (!comments.some((comment) => comment.id === input.id)) {
    return state;
  }
  return {
    ...state,
    drafts: {
      ...state.drafts,
      [input.key]: comments.filter((comment) => comment.id !== input.id),
    },
  };
}

export function clearReviewInState(
  state: ReviewDraftStoreState,
  input: { key: string },
): ReviewDraftStoreState {
  if (!state.drafts[input.key]) {
    return state;
  }
  const nextDrafts = { ...state.drafts };
  delete nextDrafts[input.key];
  return { ...state, drafts: nextDrafts };
}

export function serializeReviewDraftState(
  state: ReviewDraftStoreState,
): SerializedReviewDraftState {
  return {
    drafts: state.drafts,
    ...(state.stagedRenames && Object.keys(state.stagedRenames).length
      ? { stagedRenames: state.stagedRenames }
      : {}),
    ...(state.legacyStagedDrafts && Object.keys(state.legacyStagedDrafts).length
      ? { legacyStagedDrafts: state.legacyStagedDrafts }
      : {}),
  };
}

export function normalizePersistedState(state: unknown): ReviewDraftStoreState {
  const result = SerializedReviewDraftStateSchema.safeParse(state);
  return result.success ? serializeReviewDraftState(result.data) : { drafts: {} };
}

function applyCommentUpdates(
  comment: ReviewDraftComment,
  targetId: string,
  updates: ReviewDraftCommentUpdates,
  updatedAt: string,
): ReviewDraftComment {
  if (comment.id !== targetId) {
    return comment;
  }
  const locationChanged =
    (updates.filePath !== undefined && updates.filePath !== comment.filePath) ||
    (updates.side !== undefined && updates.side !== comment.side) ||
    (updates.lineNumber !== undefined && updates.lineNumber !== comment.lineNumber) ||
    (updates.anchor !== undefined && updates.anchor !== comment.anchor);
  const bodyChanged = updates.body !== undefined && updates.body !== comment.body;
  let sentVersionUpdate: Pick<ReviewDraftComment, "sentVersion"> = {};
  if (bodyChanged || locationChanged) {
    if (comment.sentVersion !== undefined) sentVersionUpdate = { sentVersion: null };
  } else if (updates.sentVersion !== undefined) {
    sentVersionUpdate = { sentVersion: updates.sentVersion };
  } else if (comment.sentVersion !== undefined) {
    sentVersionUpdate = { sentVersion: comment.sentVersion };
  }
  return {
    ...comment,
    ...updates,
    body: updates.body ?? comment.body,
    filePath: updates.filePath ?? comment.filePath,
    side: updates.side ?? comment.side,
    lineNumber: updates.lineNumber ?? comment.lineNumber,
    updatedAt,
    ...sentVersionUpdate,
  };
}

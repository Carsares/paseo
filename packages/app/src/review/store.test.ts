import { describe, expect, it, vi } from "vitest";
import type { StateStorage } from "zustand/middleware";
import type { ParsedDiffFile } from "@/git/use-diff-query";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { CheckoutGitFile } from "@getpaseo/protocol/messages";
import { buildReviewCommentAnchor } from "./anchor";
import {
  buildReviewAttachmentSnapshot,
  getReviewAttachmentSourceComments,
  buildReviewDraftKey,
  buildStagingReviewDraftKey,
  getStagingReviewRenameSource,
  migrateStagingReviewDraft,
  observeStagingReviewRename,
  rebindReviewDraftComment,
  addReviewDraftComment,
  saveReviewDraftComment,
  beginReviewDraftSubmission,
  settleReviewDraftSubmission,
  selectReviewDraftSubmissionPhase,
  reconcileReviewDraftComments,
  getReviewDraftComments,
  resolveReviewDraftComment,
  restoreReviewDraftComment,
  resetReviewDraftStore,
  useReviewDraftStore,
} from "./store";
import {
  addCommentToState,
  clearReviewInState,
  deleteCommentFromState,
  normalizePersistedState,
  type ReviewDraftComment,
  type ReviewDraftStoreState,
  serializeReviewDraftState,
  SerializedReviewDraftStateSchema,
  updateCommentInState,
} from "./state";

describe("staging review rename", () => {
  it("requires an unambiguous structured rename in the selected layer", () => {
    const rename = { path: "new.ts", oldPath: "old.ts", status: "renamed" as const };
    expect(getStagingReviewRenameSource([rename], "new.ts")).toBe("old.ts");
    expect(getStagingReviewRenameSource([rename], "new.ts", "different.ts")).toBeUndefined();
    expect(
      getStagingReviewRenameSource([{ ...rename, status: "copied" }], "new.ts"),
    ).toBeUndefined();
    expect(
      getStagingReviewRenameSource(
        [rename, { path: "another.ts", oldPath: "old.ts", status: "renamed" }],
        "new.ts",
      ),
    ).toBeUndefined();
  });

  it("merges existing notes, preserves statuses, handles duplicate IDs and migrates once", () => {
    resetReviewDraftStore();
    const scope = {
      serverId: "host",
      workspaceId: "workspace",
      repoRoot: "/repo",
      layer: "staged" as const,
    };
    const sourceKey = buildStagingReviewDraftKey(scope, "old.ts");
    const destinationKey = buildStagingReviewDraftKey(scope, "new.ts");
    const isolatedKeys = [
      buildStagingReviewDraftKey({ ...scope, serverId: "other" }, "old.ts"),
      buildStagingReviewDraftKey({ ...scope, workspaceId: "other" }, "old.ts"),
      buildStagingReviewDraftKey({ ...scope, repoRoot: "/other" }, "old.ts"),
      buildStagingReviewDraftKey({ ...scope, layer: "unstaged" }, "old.ts"),
    ];
    const source = makeComment({ filePath: "old.ts", resolvedAt: "2026-04-22T00:00:00.000Z" });
    const version = { body: source.body, updatedAt: source.updatedAt, filePath: source.filePath };
    const destination = makeComment({ id: "target-only", filePath: "new.ts" });
    const conflict = makeComment({ id: "conflict", filePath: "old.ts", body: "Source edit" });
    const targetConflict = { ...conflict, body: "Target edit" };
    for (const key of isolatedKeys) addReviewDraftComment({ key, comment: source });
    addReviewDraftComment({ key: sourceKey, comment: { ...source, sentVersion: version } });
    addReviewDraftComment({ key: sourceKey, comment: conflict });
    addReviewDraftComment({ key: destinationKey, comment: destination });
    addReviewDraftComment({ key: destinationKey, comment: { ...source, resolvedAt: undefined } });
    addReviewDraftComment({ key: destinationKey, comment: targetConflict });

    migrateStagingReviewDraft(scope, "old.ts", "new.ts");
    const merged = getReviewDraftComments(destinationKey)!;
    expect(merged).toHaveLength(4);
    expect(merged).toEqual([
      expect.objectContaining(destination),
      expect.objectContaining({ ...source, sentVersion: version }),
      expect.objectContaining(targetConflict),
      expect.objectContaining({ body: conflict.body }),
    ]);
    expect(new Set(merged.map(({ id }) => id)).size).toBe(4);
    expect(getReviewDraftComments(sourceKey)).toBeUndefined();
    for (const key of isolatedKeys) {
      expect(getReviewDraftComments(key)).toEqual([expect.objectContaining(source)]);
    }
    migrateStagingReviewDraft(scope, "old.ts", "new.ts");
    expect(getReviewDraftComments(destinationKey)).toBe(merged);
  });

  it("settles only the sent versions after repeated staged renames and a reused old path", () => {
    resetReviewDraftStore();
    const scope = {
      serverId: "host",
      workspaceId: "ws",
      repoRoot: "/repo",
      layer: "staged" as const,
    };
    const key = (path: string) => buildStagingReviewDraftKey(scope, path);
    const original = key("old.ts");
    const middle = key("middle.ts");
    const destination = key("new.ts");
    const file = makeFile();
    file.path = "old.ts";
    for (const hunk of file.hunks) {
      hunk.oldCount = 3;
      hunk.newCount = 3;
    }
    const anchor = buildReviewCommentAnchor(file, { side: "new", lineNumber: 41 });
    const sent = addReviewDraftComment({
      key: original,
      comment: makeComment({ filePath: "old.ts", anchor }),
    });
    const edited = addReviewDraftComment({
      key: original,
      comment: makeComment({ id: "edited", filePath: "old.ts" }),
    });
    const otherKeys = [
      buildStagingReviewDraftKey({ ...scope, workspaceId: "other" }, "old.ts"),
      buildStagingReviewDraftKey({ ...scope, layer: "unstaged" }, "old.ts"),
    ];
    for (const other of otherKeys) addReviewDraftComment({ key: other, comment: sent });

    const batchId = beginSubmission(original, [sent, edited]);
    observeStagingReviewRename(scope, stagingTree([renameTo("middle.ts")]), {
      ...file,
      path: "middle.ts",
      oldPath: "old.ts",
    });
    expect(reviewPhase(middle)).toMatchObject({ kind: "sending", commentCount: 2 });
    useReviewDraftStore.getState().updateComment({
      key: middle,
      id: edited.id,
      updates: { body: "Edited after rename" },
      updatedAt: "2026-11-28T00:01:00.000Z",
    });
    const shifted: ParsedDiffFile = {
      ...file,
      path: "new.ts",
      oldPath: "old.ts",
      additions: 2,
      hunks: file.hunks.map((hunk) =>
        Object.assign({}, hunk, {
          newCount: 4,
          lines: [
            ...hunk.lines.slice(0, 1),
            { type: "add" as const, content: "const inserted = true;" },
            ...hunk.lines.slice(1),
          ],
        }),
      ),
    };
    observeStagingReviewRename(scope, stagingTree([renameTo("new.ts")]), shifted);
    reconcileReviewDraftComments({ key: destination, diffFiles: [shifted] });
    expect(getReviewDraftComments(destination)?.[0]).toMatchObject({
      filePath: "new.ts",
      lineNumber: 42,
      sentVersion: { filePath: "new.ts", lineNumber: 42 },
    });
    expect(reviewPhase(middle)).toBeUndefined();
    expect(reviewPhase(destination)).toMatchObject({ kind: "sending", commentCount: 2 });
    const replacement = addReviewDraftComment({ key: original, comment: sent });
    const replacementBatch = beginSubmission(original, [replacement]);
    const replacementPending = getReviewDraftComments(original);

    settleReviewDraftSubmission(batchId, { kind: "accepted" });
    expect(reviewPhase(destination)).toBeUndefined();
    expect(getReviewDraftComments(destination)).toEqual([
      expect.objectContaining({ id: edited.id, body: "Edited after rename", sentVersion: null }),
    ]);
    expect(reviewPhase(original)).toMatchObject({ kind: "sending", commentCount: 1 });
    expect(getReviewDraftComments(original)).toBe(replacementPending);
    for (const other of otherKeys) expect(getReviewDraftComments(other)).toEqual([sent]);

    settleReviewDraftSubmission(batchId, { kind: "failed", message: "Stale response" });
    expect(reviewPhase(original)).toMatchObject({ kind: "sending" });
    expect(reviewPhase(destination)).toBeUndefined();
    settleReviewDraftSubmission(replacementBatch, { kind: "accepted" });
  });

  it("releases a rejected batch at the renamed path and retries the same note explicitly", () => {
    resetReviewDraftStore();
    const scope = {
      serverId: "host",
      workspaceId: "ws",
      repoRoot: "/repo",
      layer: "staged" as const,
    };
    const original = buildStagingReviewDraftKey(scope, "old.ts");
    const destination = buildStagingReviewDraftKey(scope, "new.ts");
    const sent = addReviewDraftComment({
      key: original,
      comment: makeComment({ filePath: "old.ts" }),
    });
    const conflicting = addReviewDraftComment({
      key: destination,
      comment: { ...sent, filePath: "new.ts", body: "Existing destination note" },
    });
    const batchId = beginSubmission(original, [sent]);
    migrateStagingReviewDraft(scope, "old.ts", "new.ts");
    const migrated = getReviewDraftComments(destination)![1]!;
    expect(migrated.id).not.toBe(sent.id);
    expect(
      beginReviewDraftSubmission({ key: destination, comments: [migrated], recipient }),
    ).toBeNull();
    settleReviewDraftSubmission(batchId, { kind: "failed", message: "Rejected" });

    expect(reviewPhase(original)).toBeUndefined();
    expect(reviewPhase(destination)).toEqual({ kind: "failed", message: "Rejected" });
    expect(getReviewDraftComments(destination)).toEqual([
      conflicting,
      { ...migrated, sentVersion: null },
    ]);
    const retry = beginSubmission(destination, getReviewDraftComments(destination)!);
    settleReviewDraftSubmission(batchId, { kind: "accepted" });
    expect(reviewPhase(destination)).toMatchObject({ kind: "sending", commentCount: 2 });
    settleReviewDraftSubmission(retry, { kind: "accepted" });
    expect(getReviewDraftComments(destination)).toEqual([]);
  });

  it("carries a batch through a verified return and path loop without stealing a reused source", () => {
    resetReviewDraftStore();
    const scope = {
      serverId: "host",
      workspaceId: "ws",
      repoRoot: "/repo",
      layer: "staged" as const,
    };
    const old = buildStagingReviewDraftKey(scope, "old.ts");
    const middle = buildStagingReviewDraftKey(scope, "middle.ts");
    const final = buildStagingReviewDraftKey(scope, "new.ts");
    const file = { ...makeFile(), path: "old.ts" };
    const sent = addReviewDraftComment({ key: old, comment: makeComment({ filePath: "old.ts" }) });
    const batch = beginSubmission(old, [sent]);
    const open = (path: string) =>
      observeStagingReviewRename(scope, stagingTree([renameTo(path)]), {
        ...file,
        path,
        oldPath: "old.ts",
      });
    open("middle.ts");
    observeStagingReviewRename(scope, stagingTree([{ path: "old.ts", status: "modified" }]), file);
    expect(reviewPhase(old)).toMatchObject({ kind: "sending" });
    expect(reviewPhase(middle)).toBeUndefined();
    open("middle.ts");
    open("new.ts");
    open("middle.ts");
    const reused = addReviewDraftComment({
      key: old,
      comment: { ...sent, body: "New note at the old path" },
    });
    open("middle.ts");
    expect(reviewPhase(final)).toBeUndefined();
    expect(getReviewDraftComments(old)).toEqual([reused]);
    settleReviewDraftSubmission(batch, { kind: "accepted" });
    expect(getReviewDraftComments(middle)).toEqual([]);
    expect(getReviewDraftComments(old)).toEqual([reused]);
  });

  it.each([
    ["a reused source", [renameTo("new.ts"), { path: "old.ts", status: "added" }]],
    ["a competing rename", [renameTo("new.ts"), renameTo("other.ts")]],
    [
      "an independently occupied intermediate path",
      [renameTo("new.ts"), { path: "middle.ts", status: "added" }],
    ],
  ] satisfies Array<[string, CheckoutGitFile[]]>)("keeps a batch in place given %s", (_, files) => {
    resetReviewDraftStore();
    const scope = {
      serverId: "host",
      workspaceId: "ws",
      repoRoot: "/repo",
      layer: "staged" as const,
    };
    const old = buildStagingReviewDraftKey(scope, "old.ts");
    const middle = buildStagingReviewDraftKey(scope, "middle.ts");
    const next = buildStagingReviewDraftKey(scope, "new.ts");
    const note = addReviewDraftComment({ key: old, comment: makeComment({ filePath: "old.ts" }) });
    const batchId = beginSubmission(old, [note]);
    const file = makeFile();
    observeStagingReviewRename(scope, stagingTree([renameTo("middle.ts")]), {
      ...file,
      path: "middle.ts",
      oldPath: "old.ts",
    });
    observeStagingReviewRename(scope, stagingTree(files), {
      ...file,
      path: "new.ts",
      oldPath: "old.ts",
    });
    settleReviewDraftSubmission(batchId, { kind: "failed", message: "Rejected" });
    expect(reviewPhase(next)).toBeUndefined();
    expect(getReviewDraftComments(next)).toBeUndefined();
    expect(getReviewDraftComments(middle)).toEqual([{ ...note, sentVersion: null }]);
  });

  it.each([
    ["middle.ts", "accepted"],
    ["new.ts", "accepted"],
    ["middle.ts", "failed"],
    ["new.ts", "failed"],
  ] as const)(
    "isolates the reused path when %s opens first and feedback is %s",
    (first, outcome) => {
      resetReviewDraftStore();
      const middle = reviewRenameFile("middle.ts");
      observeStagingReviewRename(stagedScope, stagingTree([renameTo(middle.path)]), middle);
      const pending = addReviewAt(middle, "Feedback for old.ts");
      const batch = beginSubmission(stagedKey(middle.path), [pending]);
      const ordinary = addReviewAt(middle, "Unsent note for old.ts", "unsent");

      const final = reviewRenameFile("new.ts");
      const reused = reviewRenameFile("middle.ts", "other.ts");
      const tree = stagingTree([
        renameTo(final.path),
        { path: reused.path, oldPath: reused.oldPath, status: "renamed" },
      ]);
      observeStagingReviewRename(stagedScope, tree, first === reused.path ? reused : final);
      expect(getReviewDraftComments(stagedKey(reused.path))).toBeUndefined();
      expect(reviewPhase(stagedKey(reused.path))).toBeUndefined();
      expect(stagedAttachment(reused)).toBeNull();
      expect(reviewPhase(stagedKey(final.path))).toMatchObject({ kind: "sending" });

      // Deliberately reuse the ID on the independent file, then settle both sends separately.
      observeStagingReviewRename(stagedScope, tree, reused);
      const separate = addReviewAt(reused, "Feedback for other.ts");
      expect(separate.id).toBe(pending.id);
      const separateBatch = beginSubmission(stagedKey(reused.path), [separate]);

      settleReviewDraftSubmission(
        batch,
        outcome === "accepted" ? { kind: outcome } : { kind: outcome, message: "Rejected" },
      );
      expect(reviewPhase(stagedKey(reused.path))).toMatchObject({ kind: "sending" });
      expect(stagedAttachment(reused)?.attachment.comments.map(({ body }) => body)).toEqual([
        separate.body,
      ]);
      expect(getReviewDraftComments(stagedKey(final.path))?.map(({ body }) => body)).toEqual(
        outcome === "accepted" ? [ordinary.body] : [pending.body, ordinary.body],
      );

      observeStagingReviewRename(stagedScope, tree, final);
      if (outcome === "failed") {
        expect(reviewPhase(stagedKey(final.path))).toEqual({ kind: "failed", message: "Rejected" });
        const retry = stagedAttachment(final)!;
        expect(retry.attachment.comments.map(({ filePath }) => filePath)).toEqual([
          final.path,
          final.path,
        ]);
        settleReviewDraftSubmission(
          beginSubmission(stagedKey(final.path), getReviewAttachmentSourceComments(retry)),
          { kind: "accepted" },
        );
        expect(getReviewDraftComments(stagedKey(final.path))).toEqual([]);
      }
      settleReviewDraftSubmission(separateBatch, { kind: "accepted" });
      expect(getReviewDraftComments(stagedKey(reused.path))).toEqual([]);
    },
  );

  it("rehydrates a rejected draft at the latest Git destination and retries explicitly", async () => {
    resetReviewDraftStore();
    const middle = reviewRenameFile("middle.ts");
    observeStagingReviewRename(stagedScope, stagingTree([renameTo(middle.path)]), middle);
    const note = addReviewAt(middle, "Persist this rejected draft");
    settleReviewDraftSubmission(beginSubmission(stagedKey(middle.path), [note]), {
      kind: "failed",
      message: "Rejected",
    });

    vi.resetModules();
    const fresh = await import("./store");
    await fresh.useReviewDraftStore.persist.rehydrate();
    expect(fresh.getReviewDraftComments(stagedKey(middle.path))).toEqual([
      expect.objectContaining({ body: note.body, sentVersion: null }),
    ]);
    expect(
      fresh.selectReviewDraftSubmissionPhase(
        fresh.useReviewDraftStore.getState(),
        stagedKey(middle.path),
      ),
    ).toBeUndefined();

    const final = reviewRenameFile("new.ts");
    const tree = stagingTree([renameTo(final.path)]);
    fresh.observeStagingReviewRename(stagedScope, tree, final);
    expect(fresh.getReviewDraftComments(stagedKey(middle.path))).toBeUndefined();
    const retry = stagedAttachment(final, fresh)!;
    expect(retry.attachment.comments).toEqual([
      expect.objectContaining({ filePath: final.path, body: note.body, lineNumber: 41 }),
    ]);
    const id = fresh.beginReviewDraftSubmission({
      key: stagedKey(final.path),
      comments: fresh.getReviewAttachmentSourceComments(retry),
      recipient,
    });
    expect(id).not.toBeNull();
    fresh.settleReviewDraftSubmission(id!, { kind: "accepted" });
    expect(fresh.getReviewDraftComments(stagedKey(final.path))).toEqual([]);
  });

  it("loads a v3 persisted draft and follows a directly verified rename", async () => {
    const old = { ...reviewRenameFile("old.ts"), oldPath: undefined };
    const note = makeComment({
      filePath: old.path,
      anchor: buildReviewCommentAnchor(old, { side: "new", lineNumber: 41 }),
    });
    const fresh = await loadLegacyReviewStore(3, old.path, [note]);
    const final = reviewRenameFile("new.ts");
    fresh.observeStagingReviewRename(stagedScope, stagingTree([renameTo(final.path)]), final);
    expect(stagedAttachment(final, fresh)?.attachment.comments).toEqual([
      expect.objectContaining({ filePath: final.path, body: note.body }),
    ]);
  });

  it("restores a v3 draft on a verified unchanged diff for a HEAD file", async () => {
    const file = { ...reviewRenameFile("old.ts"), oldPath: undefined };
    const note = makeComment({
      filePath: file.path,
      anchor: buildReviewCommentAnchor(file, { side: "new", lineNumber: 41 }),
    });
    const fresh = await loadLegacyReviewStore(3, file.path, [note]);
    fresh.observeStagingReviewRename(
      stagedScope,
      stagingTree([{ path: file.path, status: "modified" }]),
      file,
    );
    expect(fresh.getReviewDraftComments(stagedKey(file.path))).toEqual([note]);
    expect(stagedAttachment(file, fresh)?.attachment.comments[0]?.body).toBe(note.body);
  });

  it("restores a v3 staged deletion note and includes its original line in the attachment after reload", async () => {
    const { file, note, tree } = stagedDeletionReview();
    const key = stagedKey(file.path);
    const fresh = await loadLegacyReviewStore(3, file.path, [note]);
    expect(fresh.getReviewDraftComments(key)).toBeUndefined();
    expect(stagedAttachment(file, fresh)).toBeNull();

    fresh.observeStagingReviewRename(stagedScope, tree, file);
    expect(fresh.useReviewDraftStore.getState().legacyStagedDrafts?.[key]).toBeUndefined();
    expect(fresh.useReviewDraftStore.getState().stagedRenames).toBeUndefined();
    vi.resetModules();
    const reloaded = await import("./store");
    await reloaded.useReviewDraftStore.persist.rehydrate();
    reloaded.observeStagingReviewRename(stagedScope, tree, file);
    expect(reloaded.getReviewDraftComments(key)).toMatchObject([note]);
    expect(stagedAttachment(file, reloaded)?.attachment.comments).toEqual([
      expect.objectContaining({
        filePath: file.path,
        side: "old",
        lineNumber: note.lineNumber,
        body: note.body,
        context: expect.objectContaining({
          targetLine: expect.objectContaining({ content: "const value = oldValue;" }),
        }),
      }),
    ]);
  });

  it("quarantines a recovered v3 deletion after the HEAD or full patch changes, across reload and diff switches", async () => {
    const { file, note, tree } = stagedDeletionReview();
    const key = stagedKey(file.path);
    const fresh = await loadLegacyReviewStore(3, file.path, [note]);
    fresh.observeStagingReviewRename(stagedScope, tree, file);
    const original = stagedAttachment(file, fresh)!;
    expect(original.attachment.comments[0]?.body).toBe(note.body);

    const changed = structuredClone(file);
    changed.hunks[0]!.lines.at(-1)!.content = "different content outside the anchor context";
    const otherHead = { ...tree, headSha: "different-head" };
    vi.resetModules();
    const reloaded = await import("./store");
    await reloaded.useReviewDraftStore.persist.rehydrate();
    reloaded.observeStagingReviewRename(stagedScope, otherHead, changed);
    expect(reloaded.getReviewDraftComments(key) ?? []).toEqual([]);
    expect(stagedAttachment(changed, reloaded)).toBeNull();

    for (const [currentTree, diff] of [
      [tree, changed],
      [otherHead, file],
      [{ ...tree, headSha: null }, file],
      [{ ...tree, conflicts: [{ path: file.path, status: "DD" as const }] }, file],
      [tree, { ...file, status: "binary" }],
      [tree, { ...file, deletions: file.deletions + 1 }],
      [stagingTree([{ path: file.path, status: "added" }]), file],
      [stagingTree([{ path: file.path, status: "modified" }]), file],
    ] satisfies [Parameters<typeof observeStagingReviewRename>[1], ParsedDiffFile][]) {
      reloaded.observeStagingReviewRename(stagedScope, tree, file);
      const ready = stagedAttachment(file, reloaded)!;
      expect(ready.attachment.comments[0]?.body).toBe(note.body);
      reloaded.observeStagingReviewRename(stagedScope, currentTree, diff);
      expect(stagedAttachment(diff, reloaded)).toBeNull();
      expect(
        reloaded.beginReviewDraftSubmission({
          key,
          comments: reloaded.getReviewAttachmentSourceComments(ready),
          recipient,
        }),
      ).toBeNull();
    }

    reloaded.observeStagingReviewRename(stagedScope, tree, file);
    expect(stagedAttachment(file, reloaded)?.attachment.comments[0]?.body).toBe(note.body);
  });

  it("keeps bound deletion drafts out of ordinary rename migration and settles an in-flight mixed batch", async () => {
    const { file, note, tree } = stagedDeletionReview();
    const key = stagedKey(file.path);
    const fresh = await loadLegacyReviewStore(3, file.path, [note]);
    fresh.observeStagingReviewRename(stagedScope, tree, file);
    const ordinary = fresh.addReviewDraftComment({
      key,
      comment: { ...note, id: "ordinary", body: "Ordinary note" },
    });
    const snapshot = stagedAttachment(file, fresh)!;
    const batchId = fresh.beginReviewDraftSubmission({
      key,
      comments: fresh.getReviewAttachmentSourceComments(snapshot),
      recipient,
    })!;
    expect(batchId).toBeTruthy();
    fresh.saveReviewDraftComment({
      key,
      id: note.id,
      comment: { ...note, body: "Edited during send" },
    });

    const renamed = reviewRenameFile("destination.ts", file.path);
    const renamedTree = stagingTree([
      { path: renamed.path, oldPath: file.path, status: "renamed" },
    ]);
    fresh.observeStagingReviewRename(stagedScope, renamedTree, renamed);
    expect(fresh.getReviewDraftComments(key)).toEqual([]);
    expect(fresh.getReviewDraftComments(stagedKey(renamed.path))?.map(({ id }) => id)).toEqual([
      ordinary.id,
    ]);
    fresh.settleReviewDraftSubmission(batchId, { kind: "accepted" });
    expect(fresh.getReviewDraftComments(stagedKey(renamed.path))).toEqual([]);

    fresh.observeStagingReviewRename(stagedScope, tree, file);
    expect(stagedAttachment(file, fresh)?.attachment.comments.map(({ body }) => body)).toEqual([
      "Edited during send",
    ]);
    const edited = fresh.getReviewDraftComments(key)![0]!;
    const retry = fresh.beginReviewDraftSubmission({ key, comments: [edited], recipient })!;
    expect(retry).toBeTruthy();
    fresh.settleReviewDraftSubmission(retry, { kind: "accepted" });
    fresh.saveReviewDraftComment({
      key,
      id: edited.id,
      comment: { ...edited, body: "Saved after acknowledgement" },
    });
    expect(stagedAttachment(file, fresh)?.attachment.comments.map(({ body }) => body)).toEqual([
      "Saved after acknowledgement",
    ]);
    fresh.observeStagingReviewRename(stagedScope, renamedTree, renamed);
    expect(stagedAttachment(renamed, fresh)).toBeNull();
    expect(fresh.getReviewDraftComments(key)).toEqual([]);
  });

  it.each([
    "missing HEAD",
    "no loaded diff",
    "unavailable diff",
    "incomplete diff",
    "different fingerprint",
    "modified entry",
    "duplicate staged entry",
    "conflict",
    "unknown anchor",
    "new-side note",
    "different storage path",
    "different comment path",
    "different anchor path",
    "different workspace",
    "different layer",
  ] as const)(
    "keeps a v3 deletion note out of the editor and attachment with %s",
    async (reason) => {
      const { file, note, tree } = stagedDeletionReview();
      const entry = tree.staged[0]!;
      let staged = tree.staged;
      if (reason === "modified entry") staged = [{ ...entry, status: "modified" }];
      if (reason === "duplicate staged entry")
        staged = [entry, { path: "other.ts", oldPath: file.path, status: "renamed" }];
      const scope = {
        ...stagedScope,
        workspaceId: reason === "different workspace" ? "other" : stagedScope.workspaceId,
        layer: reason === "different layer" ? ("unstaged" as const) : stagedScope.layer,
      };
      const storedPath = reason === "different storage path" ? "other.ts" : file.path;
      if (reason === "unknown anchor") note.anchor = null;
      if (reason === "new-side note") note.side = "new";
      if (reason === "different comment path") note.filePath = "other.ts";
      if (reason === "different anchor path") note.anchor!.filePath = "other.ts";
      const fresh = await loadLegacyReviewStore(3, storedPath, [note]);
      const selected: ParsedDiffFile = {
        ...file,
        status: reason === "unavailable diff" ? "binary" : file.status,
        deletions: reason === "incomplete diff" ? file.deletions + 1 : file.deletions,
        hunks:
          reason === "different fingerprint"
            ? file.hunks.map((hunk) => ({ ...hunk, oldStart: hunk.oldStart + 1 }))
            : file.hunks,
      };
      fresh.observeStagingReviewRename(
        scope,
        {
          ...tree,
          headSha: reason === "missing HEAD" ? null : tree.headSha,
          staged,
          unstaged: reason === "different layer" ? tree.staged : tree.unstaged,
          conflicts: reason === "conflict" ? [{ path: file.path, status: "DD" }] : [],
        },
        reason === "no loaded diff" ? undefined : selected,
      );
      expect(fresh.useReviewDraftStore.getState().drafts).toEqual({});
      expect(
        fresh.useReviewDraftStore.getState().legacyStagedDrafts?.[stagedKey(storedPath)],
      ).toEqual([note]);
      expect(stagedAttachment(selected, fresh)).toBeNull();
    },
  );

  it.each([
    [2, "middle.ts"],
    [2, "new.ts"],
    [3, "middle.ts"],
    [3, "new.ts"],
  ] as const)("recovers v%s drafts by source when %s opens first", async (version, first) => {
    const historical = reviewRenameFile("middle.ts");
    const unknown = makeComment({ filePath: historical.path, body: "Unknown legacy source" });
    const known = makeComment({
      filePath: historical.path,
      body: "Feedback for old.ts",
      id: "known",
      anchor: buildReviewCommentAnchor(historical, { side: "new", lineNumber: 41 }),
      sentVersion: null,
    });
    // Both occupants have the same line and surrounding patch. Only the v3 anchor has a source.
    const reused = reviewRenameFile(historical.path, "other.ts");
    const final = reviewRenameFile("new.ts");
    const tree = stagingTree([
      renameTo(final.path),
      { path: reused.path, oldPath: "other.ts", status: "renamed" },
    ]);
    const fresh = await loadLegacyReviewStore(
      version,
      historical.path,
      version === 3 ? [known, unknown] : [unknown],
    );
    fresh.observeStagingReviewRename(stagedScope, tree, first === reused.path ? reused : final);
    const reusedKey = stagedKey(reused.path);
    expect(stagedAttachment(reused, fresh)).toBeNull();
    expect(fresh.getReviewDraftComments(reusedKey)).toBeUndefined();
    expect(
      fresh.beginReviewDraftSubmission({ key: reusedKey, comments: [unknown], recipient }),
    ).toBeNull();

    fresh.observeStagingReviewRename(stagedScope, tree, reused);
    const saved = fresh.addReviewDraftComment({
      key: reusedKey,
      comment: makeComment({
        id: unknown.id,
        filePath: reused.path,
        body: "New feedback for other.ts",
        anchor: buildReviewCommentAnchor(reused, { side: "new", lineNumber: 41 }),
      }),
    });
    const currentAttachment = stagedAttachment(reused, fresh)!;
    expect(currentAttachment.attachment.comments).toEqual([
      expect.objectContaining({ filePath: reused.path, body: saved.body }),
    ]);
    fresh.observeStagingReviewRename(stagedScope, tree, final);
    if (version === 3) {
      const retry = stagedAttachment(final, fresh)!;
      expect(retry.attachment.comments).toEqual([
        expect.objectContaining({ filePath: final.path, body: known.body }),
      ]);
      const id = fresh.beginReviewDraftSubmission({
        key: stagedKey(final.path),
        comments: fresh.getReviewAttachmentSourceComments(retry),
        recipient,
      });
      expect(id).not.toBeNull();
      fresh.settleReviewDraftSubmission(id!, { kind: "accepted" });
    } else {
      expect(stagedAttachment(final, fresh)).toBeNull();
    }

    vi.resetModules();
    const reloaded = await import("./store");
    await reloaded.useReviewDraftStore.persist.rehydrate();
    reloaded.observeStagingReviewRename(stagedScope, tree, reused);
    expect(reloaded.useReviewDraftStore.getState().legacyStagedDrafts?.[reusedKey]).toEqual([
      unknown,
    ]);
    expect(reloaded.getReviewDraftComments(reusedKey)).toEqual([saved]);
    expect(stagedAttachment(final, reloaded)).toBeNull();
  });
});

async function loadLegacyReviewStore(
  version: number,
  path: string,
  comments: readonly ReviewDraftComment[],
) {
  await asyncStorage.setItem(
    "@paseo:review-draft-store",
    JSON.stringify({ version, state: { drafts: { [stagedKey(path)]: comments } } }),
  );
  vi.resetModules();
  const fresh = await import("./store");
  await fresh.useReviewDraftStore.persist.rehydrate();
  return fresh;
}

const stagedScope = {
  serverId: "host",
  workspaceId: "ws",
  repoRoot: "/repo",
  layer: "staged",
} as const;
const stagedKey = (path: string) => buildStagingReviewDraftKey(stagedScope, path);

function stagedDeletionReview() {
  const file: ParsedDiffFile = {
    path: "removed.ts",
    status: "ok",
    isNew: false,
    isDeleted: true,
    additions: 0,
    deletions: 5,
    hunks: [
      {
        oldStart: 1,
        oldCount: 5,
        newStart: 0,
        newCount: 0,
        lines: [
          { type: "header", content: "@@ -1,5 +0,0 @@" },
          { type: "remove", content: "const value = oldValue;" },
          { type: "remove", content: "return value;" },
          { type: "remove", content: "next line" },
          { type: "remove", content: "last context line" },
          { type: "remove", content: "line outside the anchor context" },
        ],
      },
    ],
  };
  const location = { side: "old", lineNumber: 1 } as const;
  const note = makeComment({
    filePath: file.path,
    ...location,
    anchor: buildReviewCommentAnchor(file, location),
  });
  return { file, note, tree: stagingTree([{ path: file.path, status: "deleted" }]) };
}

function reviewRenameFile(path: string, oldPath = "old.ts"): ParsedDiffFile {
  const file = makeFile();
  for (const hunk of file.hunks) {
    hunk.oldCount = 3;
    hunk.newCount = 3;
  }
  return { ...file, path, oldPath };
}

function addReviewAt(file: ParsedDiffFile, body: string, id?: string): ReviewDraftComment {
  return addReviewDraftComment({
    key: stagedKey(file.path),
    comment: makeComment({
      ...(id ? { id } : {}),
      filePath: file.path,
      body,
      anchor: buildReviewCommentAnchor(file, { side: "new", lineNumber: 41 }),
    }),
  });
}

function stagedAttachment(
  file: ParsedDiffFile,
  store = { getReviewDraftComments, buildReviewAttachmentSnapshot },
) {
  const key = stagedKey(file.path);
  return store.buildReviewAttachmentSnapshot({
    reviewDraftKey: key,
    cwd: stagedScope.repoRoot,
    mode: "uncommitted",
    comments: store.getReviewDraftComments(key) ?? [],
    diffFiles: [file],
  });
}

function renameTo(path: string): CheckoutGitFile {
  return { path, oldPath: "old.ts", status: "renamed" };
}

function stagingTree(staged: CheckoutGitFile[]) {
  return {
    staged,
    headSha: "same-head",
    currentBranch: "main",
    unstaged: [],
    untracked: [],
    conflicts: [],
  };
}

const recipient = {
  agentId: "agent",
  tab: { key: "agent", tabId: "agent", kind: "agent", target: { kind: "agent", agentId: "agent" } },
} as const;

function beginSubmission(key: string, comments: readonly ReviewDraftComment[]) {
  const id = beginReviewDraftSubmission({ key, comments, recipient });
  if (!id) throw new Error("Review submission did not start");
  return id;
}

function reviewPhase(key: string) {
  return selectReviewDraftSubmissionPhase(useReviewDraftStore.getState(), key);
}

const asyncStorage = vi.hoisted(() => {
  const values = new Map<string, string>();
  return {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: async (key: string) => {
      values.delete(key);
    },
  };
});

vi.mock("@react-native-async-storage/async-storage", () => ({ default: asyncStorage }));

function emptyState(): ReviewDraftStoreState {
  return { drafts: {} };
}

function makeComment(overrides: Partial<ReviewDraftComment> = {}): ReviewDraftComment {
  return {
    id: "comment-1",
    filePath: "src/example.ts",
    side: "new",
    lineNumber: 41,
    body: "Please simplify this.",
    createdAt: "2026-04-21T00:00:00.000Z",
    updatedAt: "2026-04-21T00:00:00.000Z",
    ...overrides,
  };
}

function makeFile(): ParsedDiffFile {
  return {
    path: "src/example.ts",
    isNew: false,
    isDeleted: false,
    additions: 1,
    deletions: 1,
    status: "ok",
    hunks: [
      {
        oldStart: 40,
        oldCount: 4,
        newStart: 40,
        newCount: 4,
        lines: [
          { type: "header", content: "@@ -40,4 +40,4 @@" },
          { type: "context", content: "const before = true;" },
          { type: "remove", content: "const value = oldValue;" },
          { type: "add", content: "const value = newValue;" },
          { type: "context", content: "return value;" },
        ],
      },
    ],
  };
}

function createMemoryStorage(): StateStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: async (key) => values.get(key) ?? null,
    setItem: async (key, value) => {
      values.set(key, value);
    },
    removeItem: async (key) => {
      values.delete(key);
    },
  };
}

describe("buildReviewDraftKey", () => {
  it("scopes by server, workspace-or-cwd, diff mode, base ref, and whitespace mode", () => {
    const base = buildReviewDraftKey({
      serverId: " local ",
      workspaceId: " workspace-1 ",
      cwd: "/repo",
      mode: "base",
      baseRef: " main ",
      ignoreWhitespace: false,
    });

    expect(base).toBe(
      "review:server=local:workspace=workspace-1:mode=base:base=main:ignoreWhitespace=false",
    );
    expect(
      buildReviewDraftKey({
        serverId: "local",
        workspaceId: "workspace-1",
        cwd: "/repo",
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: true,
      }),
    ).not.toBe(base);
    expect(
      buildReviewDraftKey({
        serverId: "local",
        workspaceId: null,
        cwd: "/repo/",
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: false,
      }),
    ).toBe("review:server=local:cwd=%2Frepo:mode=base:base=main:ignoreWhitespace=false");
  });
});

describe("normalizePersistedState", () => {
  it("keeps v1 review comments for migration while dropping the legacy mode field", async () => {
    const backing = createMemoryStorage();
    const legacyState = {
      drafts: { "review:key": [makeComment()] },
      activeModesByScope: { "review:scope": "base" },
    };
    backing.values.set(
      "@paseo:review-draft-store",
      JSON.stringify({ state: legacyState, version: 1 }),
    );
    const storage = createValidatedPersistStorage(backing, SerializedReviewDraftStateSchema);

    const stored = await storage.getItem("@paseo:review-draft-store");
    const normalized = normalizePersistedState(stored?.state);

    expect(normalized.drafts["review:key"]).toEqual([makeComment()]);
    expect(backing.values.has("@paseo:review-draft-store")).toBe(true);
  });

  it("rejects the complete payload when any draft comment or field is invalid", () => {
    const normalized = normalizePersistedState({
      drafts: {
        "review:key": [
          {
            id: "comment-1",
            filePath: "src/example.ts",
            side: "new",
            lineNumber: 41,
            body: "Keep me.",
            createdAt: "2026-04-21T00:00:00.000Z",
            updatedAt: "2026-04-21T00:00:00.000Z",
          },
          { id: "bad", filePath: "src/example.ts" },
        ],
      },
      // Old persisted field — must be tolerated and ignored, not migrated.
      activeModesByScope: {
        "review:scope:base": "base",
        "review:scope:dirty": "uncommitted",
      },
    });

    expect(normalized.drafts).toEqual({});
  });

  it("returns empty state for null, non-object, or malformed inputs", () => {
    expect(normalizePersistedState(null)).toEqual({ drafts: {} });
    expect(normalizePersistedState("nope")).toEqual({ drafts: {} });
    expect(normalizePersistedState({ drafts: [] })).toEqual({ drafts: {} });
  });
});

describe("serializeReviewDraftState", () => {
  it("serialized output does not contain the legacy activeModesByScope field", () => {
    const state = addCommentToState(emptyState(), { key: "review:key", comment: makeComment() });

    const serialized = serializeReviewDraftState(state);

    expect(Object.keys(serialized)).toEqual(["drafts"]);
    expect("activeModesByScope" in serialized).toBe(false);
    expect(serialized.drafts["review:key"]).toHaveLength(1);
  });
});

describe("review draft reducers", () => {
  it("adds, updates, and deletes draft comments by key", () => {
    let state = emptyState();
    const comment = makeComment();

    state = addCommentToState(state, { key: "review:key", comment });
    expect(state.drafts["review:key"]).toEqual([comment]);

    state = updateCommentInState(state, {
      key: "review:key",
      id: comment.id,
      updates: { body: "Please simplify this condition." },
      updatedAt: "2026-04-21T00:01:00.000Z",
    });
    expect(state.drafts["review:key"]?.[0]).toEqual({
      ...comment,
      body: "Please simplify this condition.",
      updatedAt: "2026-04-21T00:01:00.000Z",
    });

    state = deleteCommentFromState(state, { key: "review:key", id: comment.id });
    expect(state.drafts["review:key"]).toEqual([]);
  });

  it("keeps state identity on no-op updates, deletes, and clears", () => {
    const state = addCommentToState(emptyState(), {
      key: "review:key",
      comment: makeComment(),
    });

    expect(
      updateCommentInState(state, {
        key: "review:key",
        id: "missing",
        updates: { body: "x" },
        updatedAt: "2026-04-21T00:01:00.000Z",
      }),
    ).toBe(state);
    expect(deleteCommentFromState(state, { key: "review:key", id: "missing" })).toBe(state);
    expect(clearReviewInState(state, { key: "other-key" })).toBe(state);
  });
});

describe("review comment lifecycle", () => {
  it("keeps a manual rebind at the same coordinates after the old version is acknowledged", () => {
    resetReviewDraftStore();
    const key = "review:key";
    const file = makeFile();
    const anchor = buildReviewCommentAnchor(file, { side: "new", lineNumber: 41 });
    if (!anchor) throw new Error("Expected a review target");
    const sent = addReviewDraftComment({ key, comment: makeComment({ anchor }) });
    const batch = beginSubmission(key, [sent]);
    rebindReviewDraftComment({ key, id: sent.id, anchor });
    reconcileReviewDraftComments({ key, diffFiles: [file] });
    settleReviewDraftSubmission(batch, { kind: "accepted" });
    expect(getReviewDraftComments(key)).toEqual([
      expect.objectContaining({ id: sent.id, body: sent.body, anchor, sentVersion: null }),
    ]);
  });
  it("resolves one comment and restores the same record", () => {
    resetReviewDraftStore();
    const first = addReviewDraftComment({ key: "review:key", comment: makeComment() });
    const second = addReviewDraftComment({
      key: "review:key",
      comment: makeComment({ id: "comment-2", body: "Keep this visible." }),
    });

    resolveReviewDraftComment({ key: "review:key", id: first.id });
    expect(getReviewDraftComments("review:key")).toEqual([
      expect.objectContaining({ id: first.id, resolvedAt: expect.any(String) }),
      second,
    ]);

    restoreReviewDraftComment({ key: "review:key", id: first.id });
    expect(getReviewDraftComments("review:key")).toEqual([
      expect.objectContaining({ id: first.id, resolvedAt: null }),
      second,
    ]);
    resetReviewDraftStore();
  });

  it("keeps an asynchronously edited or rebound comment after send acknowledgement", () => {
    resetReviewDraftStore();
    const submitted = addReviewDraftComment({ key: "review:key", comment: makeComment() });
    const batchId = beginSubmission("review:key", [submitted]);

    useReviewDraftStore.getState().updateComment({
      key: "review:key",
      id: submitted.id,
      updates: { body: "Edited while sending", lineNumber: 9 },
      updatedAt: "2026-11-28T00:01:00.000Z",
    });
    settleReviewDraftSubmission(batchId, { kind: "accepted" });

    expect(getReviewDraftComments("review:key")).toEqual([
      expect.objectContaining({
        id: submitted.id,
        body: "Edited while sending",
        lineNumber: 9,
        sentVersion: null,
      }),
    ]);
    resetReviewDraftStore();
  });

  it("clears the in-flight version on send failure without deleting the draft", () => {
    resetReviewDraftStore();
    const submitted = addReviewDraftComment({ key: "review:key", comment: makeComment() });
    const batchId = beginSubmission("review:key", [submitted]);
    expect(getReviewDraftComments("review:key")?.[0]?.sentVersion).toEqual(
      expect.objectContaining({
        body: submitted.body,
        filePath: submitted.filePath,
        side: submitted.side,
        lineNumber: submitted.lineNumber,
      }),
    );

    settleReviewDraftSubmission(batchId, { kind: "failed", message: "Rejected" });

    expect(getReviewDraftComments("review:key")).toEqual([
      expect.objectContaining({ id: submitted.id, sentVersion: null }),
    ]);
    resetReviewDraftStore();
  });
});

describe("buildReviewAttachmentSnapshot", () => {
  it("builds a bounded workspace review attachment and skips missing targets", () => {
    const snapshot = buildReviewAttachmentSnapshot({
      reviewDraftKey: "review:key",
      cwd: "/repo",
      mode: "base",
      baseRef: "main",
      comments: [
        {
          id: "comment-1",
          filePath: "src/example.ts",
          side: "new",
          lineNumber: 41,
          body: "Please simplify this.",
          createdAt: "2026-04-21T00:00:00.000Z",
          updatedAt: "2026-04-21T00:00:00.000Z",
        },
        {
          id: "comment-2",
          filePath: "src/missing.ts",
          side: "new",
          lineNumber: 99,
          body: "This target is stale.",
          createdAt: "2026-04-21T00:00:00.000Z",
          updatedAt: "2026-04-21T00:00:00.000Z",
        },
      ],
      diffFiles: [makeFile()],
    });

    expect(snapshot).toEqual({
      kind: "review",
      reviewDraftKey: "review:key",
      commentCount: 1,
      attachment: {
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/repo",
        mode: "base",
        baseRef: "main",
        comments: [
          {
            filePath: "src/example.ts",
            side: "new",
            lineNumber: 41,
            body: "Please simplify this.",
            context: {
              hunkHeader: "@@ -40,4 +40,4 @@",
              targetLine: {
                oldLineNumber: null,
                newLineNumber: 41,
                type: "add",
                content: "const value = newValue;",
              },
              lines: [
                {
                  oldLineNumber: 40,
                  newLineNumber: 40,
                  type: "context",
                  content: "const before = true;",
                },
                {
                  oldLineNumber: 41,
                  newLineNumber: null,
                  type: "remove",
                  content: "const value = oldValue;",
                },
                {
                  oldLineNumber: null,
                  newLineNumber: 41,
                  type: "add",
                  content: "const value = newValue;",
                },
                {
                  oldLineNumber: 42,
                  newLineNumber: 42,
                  type: "context",
                  content: "return value;",
                },
              ],
            },
          },
        ],
      },
    });
  });
});

describe("successful feedback cleanup", () => {
  it("clears sent versions only, preserving edits, additions and other workspace drafts", () => {
    resetReviewDraftStore();
    const first = addReviewDraftComment({ key: "first", comment: makeComment() });
    const edited = addReviewDraftComment({
      key: "first",
      comment: makeComment({ id: "edited", body: "Before send" }),
    });
    const other = addReviewDraftComment({ key: "other", comment: makeComment({ id: "other" }) });
    const batchId = beginSubmission("first", [first, edited]);
    useReviewDraftStore.getState().updateComment({
      key: "first",
      id: edited.id,
      updates: { body: "After send" },
      updatedAt: edited.updatedAt,
    });
    const added = addReviewDraftComment({ key: "first", comment: makeComment({ id: "added" }) });
    settleReviewDraftSubmission(batchId, { kind: "accepted" });
    expect(getReviewDraftComments("first")).toEqual([
      { ...edited, body: "After send", sentVersion: null },
      added,
    ]);
    expect(getReviewDraftComments("other")).toEqual([other]);
    resetReviewDraftStore();
  });
});

it("saves an acknowledged open edit as a new version and keeps subsequent edits on that record", () => {
  resetReviewDraftStore();
  const submitted = addReviewDraftComment({ key: "first", comment: makeComment() });
  const batchId = beginSubmission("first", [submitted]);
  settleReviewDraftSubmission(batchId, { kind: "accepted" });
  saveReviewDraftComment({
    key: "first",
    id: submitted.id,
    comment: { ...submitted, body: "Open edit after acknowledgement" },
  });
  const restored = getReviewDraftComments("first")![0]!;
  expect(restored.body).toBe("Open edit after acknowledgement");
  expect(restored.id).not.toBe(submitted.id);
  settleReviewDraftSubmission(batchId, { kind: "accepted" });
  expect(getReviewDraftComments("first")).toEqual([restored]);
  saveReviewDraftComment({
    key: "first",
    id: restored.id,
    comment: { ...restored, body: "Saved again" },
  });
  expect(getReviewDraftComments("first")).toMatchObject([{ id: restored.id, body: "Saved again" }]);
  resetReviewDraftStore();
});

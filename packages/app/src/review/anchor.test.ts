import { describe, expect, it } from "vitest";
import type { ParsedDiffFile } from "@/git/use-diff-query";
import { buildReviewCommentAnchor, resolveReviewComment } from "./anchor";
import type { ReviewDraftComment } from "./state";

function makeFile(
  path: string,
  lines: ParsedDiffFile["hunks"][number]["lines"],
  options: Partial<ParsedDiffFile> = {},
): ParsedDiffFile {
  return {
    path,
    isNew: false,
    isDeleted: false,
    additions: lines.filter((line) => line.type === "add").length,
    deletions: lines.filter((line) => line.type === "remove").length,
    status: "ok",
    hunks: [
      {
        oldStart: 1,
        oldCount: lines.filter((line) => line.type !== "add" && line.type !== "header").length,
        newStart: 1,
        newCount: lines.filter((line) => line.type !== "remove" && line.type !== "header").length,
        lines,
      },
    ],
    ...options,
  };
}

function makeComment(file: ParsedDiffFile, lineNumber: number): ReviewDraftComment {
  const anchor = buildReviewCommentAnchor(file, { side: "new", lineNumber });
  return {
    id: "comment-1",
    filePath: file.path,
    side: "new",
    lineNumber,
    body: "Please check this line.",
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    anchor,
    anchorStatus: anchor ? "verified" : "pending",
  };
}

describe("review comment anchors", () => {
  it("uses the same snapshot position when the diff identity is unchanged", () => {
    const file = makeFile("src/example.ts", [
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "add", content: "const value = 1;" },
    ]);
    const comment = makeComment(file, 1);

    const resolution = resolveReviewComment(comment, [file]);

    expect(resolution.status).toBe("located");
    expect(resolution.target?.content).toBe("const value = 1;");
  });

  it("follows a unique target after an insertion before the original line", () => {
    const original = makeFile("src/example.ts", [
      { type: "header", content: "@@ -1,3 +1,3 @@" },
      { type: "context", content: "before" },
      { type: "add", content: "target" },
      { type: "context", content: "after" },
    ]);
    const comment = makeComment(original, 2);
    const changed = makeFile("src/example.ts", [
      { type: "header", content: "@@ -1,4 +1,4 @@" },
      { type: "context", content: "before" },
      { type: "add", content: "inserted" },
      { type: "add", content: "target" },
      { type: "context", content: "after" },
    ]);

    const resolution = resolveReviewComment(comment, [changed]);

    expect(resolution.status).toBe("located");
    expect(resolution.target?.lineNumber).toBe(3);
    expect(resolution.target?.content).toBe("target");
  });

  it("marks repeated text without unique context as ambiguous", () => {
    const original = makeFile("src/example.ts", [
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "add", content: "target" },
    ]);
    const comment = makeComment(original, 1);
    const changed: ParsedDiffFile = {
      ...original,
      additions: 2,
      hunks: [
        original.hunks[0]!,
        {
          ...original.hunks[0]!,
          newStart: 3,
          lines: [
            { type: "header", content: "@@ -3 +3 @@" },
            { type: "add", content: "target" },
          ],
        },
      ],
    };

    const resolution = resolveReviewComment(comment, [changed]);

    expect(resolution.status).toBe("ambiguous");
    expect(resolution.target).toBeNull();
  });

  it("does not attach a note from the first of two identical blocks to the surviving block", () => {
    const added = (content: string) => ({ type: "add" as const, content });
    const block = ["before-1", "before-2", "before-3", "target", "after-1", "after-2", "after-3"];
    const separator = Array.from({ length: 9 }, (_, index) => "separator-" + index);
    const original = makeFile("example.ts", [...block, ...separator, ...block].map(added));
    const comment = makeComment(original, 4);
    const changed = makeFile(original.path, [...separator, ...block].map(added));

    expect(comment.anchor?.sourceContextUnique).toBe(false);
    expect(resolveReviewComment(comment, [original]).target?.lineNumber).toBe(4);
    expect(resolveReviewComment(comment, [changed])).toMatchObject({
      status: "ambiguous",
      target: null,
    });
    expect(makeComment(changed, 13).anchor?.sourceContextUnique).toBe(true);
  });

  it("keeps pre-evidence anchors and incomplete parsed diffs out of automatic relocation", () => {
    const added = (content: string) => ({ type: "add" as const, content });
    const original = makeFile("example.ts", [added("target")]);
    const changed = makeFile(original.path, [added("inserted"), added("target")]);
    const comment = makeComment(original, 1);
    const legacy = { ...comment, anchor: { ...comment.anchor!, sourceContextUnique: undefined } };
    const partial = {
      ...changed,
      hunks: [{ ...changed.hunks[0]!, newCount: 3 }],
    };

    expect(resolveReviewComment(legacy, [original]).target?.lineNumber).toBe(1);
    expect(resolveReviewComment(legacy, [changed])).toMatchObject({
      status: "missing",
      target: null,
    });
    expect(resolveReviewComment(comment, [partial])).toMatchObject({
      status: "missing",
      target: null,
    });
    expect(makeComment(partial, 2).anchor?.sourceContextUnique).toBe(false);
  });

  it("moves a deleted target into the missing list", () => {
    const original = makeFile("src/example.ts", [
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "add", content: "target" },
    ]);
    const comment = makeComment(original, 1);
    const changed = makeFile("src/example.ts", [
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "add", content: "replacement" },
    ]);

    const resolution = resolveReviewComment(comment, [changed]);

    expect(resolution.status).toBe("missing");
    expect(resolution.target).toBeNull();
  });

  it("uses an explicit old path mapping for a rename", () => {
    const original = makeFile("old.ts", [
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "add", content: "target" },
    ]);
    const comment = makeComment(original, 1);
    const renamed = makeFile(
      "new.ts",
      [
        { type: "header", content: "@@ -1 +1 @@" },
        { type: "add", content: "target" },
      ],
      { oldPath: "old.ts" },
    );

    const resolution = resolveReviewComment(comment, [renamed]);

    expect(resolution.status).toBe("located");
    expect(resolution.file?.path).toBe("new.ts");
  });

  it("keeps legacy comments readable at their original position", () => {
    const file = makeFile("src/example.ts", [
      { type: "header", content: "@@ -1 +1 @@" },
      { type: "add", content: "target" },
    ]);
    const legacy: ReviewDraftComment = {
      id: "legacy",
      filePath: file.path,
      side: "new",
      lineNumber: 1,
      body: "Legacy note",
      createdAt: "2026-11-28T00:00:00.000Z",
      updatedAt: "2026-11-28T00:00:00.000Z",
    };

    const resolution = resolveReviewComment(legacy, [file]);

    expect(resolution.status).toBe("legacy");
    expect(resolution.target?.lineNumber).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import { reportArtifactsSchema, validReportArtifacts, type ReportArtifact } from "./artifacts.js";

const jpeg =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIyAYG//2Q==";
const screenshot = (dataBase64: string): ReportArtifact => ({
  kind: "screenshot",
  label: "Screenshot",
  image: { mimeType: "image/jpeg", dataBase64 },
});

describe("reported screenshot validation", () => {
  it("admits an actual JPEG and rejects truncated, oversized dimensions, and mislabelled images", () => {
    expect(validReportArtifacts([screenshot(jpeg)])).toBe(true);
    const bytes = Buffer.from(jpeg, "base64");
    expect(validReportArtifacts([screenshot(bytes.subarray(0, -2).toString("base64"))])).toBe(
      false,
    );
    const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
    expect(frame).toBeGreaterThan(0);
    bytes.writeUInt16BE(4097, frame + 7);
    expect(validReportArtifacts([screenshot(bytes.toString("base64"))])).toBe(false);
    expect(validReportArtifacts([screenshot(`data:image/jpeg;base64,${jpeg}`)])).toBe(false);
  });

  it("enforces the decoded byte limit even when both encodings have the same length", () => {
    const original = Buffer.from(jpeg, "base64");
    const withComment = (size: number) => {
      const comment = Buffer.alloc(size - original.length);
      comment.writeUInt16BE(0xfffe, 0);
      comment.writeUInt16BE(comment.length - 2, 2);
      return screenshot(
        Buffer.concat([original.subarray(0, 2), comment, original.subarray(2)]).toString("base64"),
      );
    };
    const atLimit = withComment(64 * 1024);
    const tooLarge = withComment(64 * 1024 + 1);
    expect(reportArtifactsSchema.safeParse([tooLarge]).success).toBe(true);
    expect(validReportArtifacts([atLimit])).toBe(true);
    expect(validReportArtifacts([tooLarge])).toBe(false);
  });
});

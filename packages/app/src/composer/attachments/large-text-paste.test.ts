import { describe, expect, it } from "vitest";
import { pastedTextFile, prepareLargeTextPaste, reservePastedTextFile } from "./large-text-paste";

describe("large clipboard text", () => {
  it.each([
    ["a".repeat(32767), "a".repeat(32768)],
    ["中".repeat(10922) + "a", "中".repeat(10922) + "ab"],
    ["🙂".repeat(8191) + "abc", "🙂".repeat(8192)],
  ])("converts at 32 KiB of UTF-8, not UTF-16 units", (below, at) => {
    expect(prepareLargeTextPaste(below, false)).toBeNull();
    expect(prepareLargeTextPaste(at, false)?.byteLength).toBe(32768);
    expect(prepareLargeTextPaste(at, true)).toBeNull();
  });

  it("keeps exact contents and picks a name that differs from existing attachments", async () => {
    const text = " a\r\n" + "🙂".repeat(8192) + "\n ";
    const bytes = prepareLargeTextPaste(text, false);
    if (!bytes) throw new Error("Expected a text attachment");
    const file = pastedTextFile(bytes, ["Pasted-text.txt", "pasted-text-2.txt"]);
    expect(file.fileName).toBe("pasted-text-3.txt");
    expect(file.mimeType).toBe("text/plain");
    expect(new TextDecoder().decode(await file.readBytes())).toBe(text);
  });

  it("reserves distinct in-progress names for each owner and reuses a failed name", () => {
    const bytes = new Uint8Array(32768);
    const first = reservePastedTextFile("draft-a", bytes, []);
    const second = reservePastedTextFile("draft-a", bytes, []);
    const other = reservePastedTextFile("draft-b", bytes, []);
    expect(first.file.fileName).toBe("pasted-text.txt");
    expect(second.file.fileName).toBe("pasted-text-2.txt");
    expect(other.file.fileName).toBe("pasted-text.txt");
    first.release();
    second.release();
    other.release();
    const retry = reservePastedTextFile("draft-a", bytes, [second.file.fileName]);
    expect(retry.file.fileName).toBe(first.file.fileName);
    retry.release();
  });
});

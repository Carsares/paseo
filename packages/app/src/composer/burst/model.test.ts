/** @vitest-environment jsdom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import { buildBurstPayload, useBurstDraft } from "./model";

describe("buildBurstPayload", () => {
  it("keeps attachment references under the part they belong to and in submission order", () => {
    const result = buildBurstPayload(
      [
        { id: "a", text: "first", attachments: ["image.png", "quote"] },
        { id: "b", text: "second", attachments: [] },
        { id: "c", text: "", attachments: ["reference.pdf"] },
      ],
      { text: "tail", attachments: ["image.png"] },
      (attachment) => attachment,
    );
    expect(result).toEqual({
      count: 4,
      text: [
        'Part 1:\nfirst\nAttachments: #1 "image.png", #2 "quote"',
        "Part 2:\nsecond",
        'Part 3:\nAttachments: #3 "reference.pdf"',
        'Part 4:\ntail\nAttachments: #4 "image.png"',
      ].join("\n\n"),
      attachments: ["image.png", "quote", "reference.pdf", "image.png"],
    });
  });

  it("keeps single-part text as typed and ignores a blank tail", () => {
    const describeAttachment = (attachment: string) => attachment;
    expect(
      buildBurstPayload(
        [{ id: "a", text: "  line one\nline two", attachments: ["image"] }],
        { text: " \n", attachments: [] },
        describeAttachment,
      ),
    ).toEqual({ count: 1, text: "  line one\nline two", attachments: ["image"] });
    expect(buildBurstPayload([], { text: "", attachments: ["image"] }, describeAttachment)).toEqual(
      { count: 1, text: "", attachments: ["image"] },
    );
    expect(buildBurstPayload([], { text: " \n", attachments: [] }, describeAttachment)).toEqual({
      count: 0,
      text: "",
      attachments: [],
    });
  });
});

interface Image {
  kind: "image";
  metadata: { id: string };
}
type ScopedDraft = ReturnType<typeof useBurstDraft<Image>>;

describe("useBurstDraft", () => {
  const hostA = JSON.stringify(["test", "host-a", "/repo", "topic-1"]);
  const hostB = JSON.stringify(["test", "host-b", "/repo", "topic-1"]);
  const topicB = JSON.stringify(["test", "host-a", "/repo", "topic-2"]);

  it("isolates host and topic scopes, sharing a draft across mounts of the same scope", () => {
    const root = createRoot(document.createElement("div"));
    const drafts = new Map<string, ScopedDraft>();
    function Composer({ scope, name }: { scope: string; name: string }) {
      const draft = useBurstDraft<Image>(scope);
      drafts.set(name, draft);
      return null;
    }
    const render = (scope: string) =>
      act(() =>
        root.render(
          createElement(
            "div",
            null,
            createElement(Composer, { scope, name: "current" }),
            createElement(Composer, { scope: hostA, name: "shared" }),
          ),
        ),
      );
    const current = () => drafts.get("current")!;
    try {
      render(hostA);
      act(() => {
        current().stage({ text: "A1", attachments: [] });
      });
      expect(drafts.get("shared")?.segments[0]?.text).toBe("A1");
      const firstId = current().segments[0]?.id;
      render(hostB);
      expect(current().segments).toEqual([]);
      act(() => {
        current().stage({ text: "B1", attachments: [] });
      });
      render(topicB);
      expect(current().segments).toEqual([]);
      render(hostA);
      expect(current().segments).toMatchObject([{ id: firstId, text: "A1" }]);
    } finally {
      act(() => {
        current().reset();
        drafts.get("shared")?.reset();
        root.unmount();
      });
      const cleanup = createRoot(document.createElement("div"));
      act(() => cleanup.render(createElement(Composer, { scope: hostB, name: "hostB" })));
      act(() => {
        drafts.get("hostB")?.reset();
        cleanup.unmount();
      });
    }
  });

  it("undoes clear, removal and editing in order and retains image data until reset", () => {
    const root = createRoot(document.createElement("div"));
    const image: Image = { kind: "image", metadata: { id: "burst-test-image" } };
    const source = [image];
    let draft: ScopedDraft;
    function Composer() {
      draft = useBurstDraft<Image>(JSON.stringify(["test", "undo"]));
      return null;
    }
    act(() => root.render(createElement(Composer)));
    try {
      act(() => {
        expect(draft.stage({ text: " ", attachments: [] })).toBeUndefined();
        expect(draft.stage({ text: "first", attachments: source })).toMatchObject({
          text: "first",
          attachments: [image],
        });
        source.length = 0;
        expect(draft.stage({ text: "second", attachments: [] })).toMatchObject({
          text: "second",
          attachments: [],
        });
      });
      const first = draft!.segments[0]!;
      const second = draft!.segments[1]!;
      expect(first.attachments).toEqual([image]);

      act(() => {
        draft.edit(first.id, "edited");
        draft.remove(second.id);
        draft.clear();
      });
      expect(draft!.segments).toEqual([]);
      expect(collectRetainedAttachmentIds().has(image.metadata.id)).toBe(true);

      act(() => draft.undo());
      expect(draft!.segments).toEqual([{ ...first, text: "edited" }]);
      act(() => draft.undo());
      expect(draft!.segments).toEqual([{ ...first, text: "edited" }, second]);
      act(() => draft.undo());
      expect(draft!.segments).toEqual([first, second]);
      act(() => draft.reset());
      expect(draft!.segments).toEqual([]);
      expect(draft!.canUndo).toBe(false);
      expect(collectRetainedAttachmentIds().has(image.metadata.id)).toBe(false);
    } finally {
      act(() => {
        draft.reset();
        root.unmount();
      });
    }
  });

  it("restores a cleared group's identity and rejects a receipt for a replaced group", () => {
    const root = createRoot(document.createElement("div"));
    let draft: ScopedDraft;
    function Composer() {
      draft = useBurstDraft<Image>("burst-group-identity-test");
      return null;
    }
    act(() => root.render(createElement(Composer)));
    const input = { text: "Same content", attachments: [] };
    try {
      expect(draft!.groupId).toBeNull();
      act(() => draft.stage(input, "expert"));
      const sent = draft!;
      expect(sent.groupId).toEqual(expect.any(String));
      act(() => draft.stage(input, "main"));
      const main = draft!;
      expect(main.groupId).not.toBe(sent.groupId);
      expect(main.segments).toHaveLength(1);
      act(() => draft.selectDestination("expert"));
      expect(draft!.groupId).toBe(sent.groupId);
      act(() => draft.clear());
      expect(draft!.groupId).toBeNull();
      act(() => draft.undo());
      expect(draft!.groupId).toBe(sent.groupId);
      act(() => draft.clear());
      act(() => draft.stage(input, "expert"));
      expect(draft!.groupId).not.toBe(sent.groupId);
      expect(sent.resetIfCurrent("expert", sent.groupId!, sent.segments)).toBe(false);
      act(() => draft.selectDestination("main"));
      expect(draft!.groupId).toBe(main.groupId);
      expect(draft!.segments).toBe(main.segments);
    } finally {
      act(() => {
        draft.selectDestination("main");
        draft.reset();
        draft.reset();
        root.unmount();
      });
    }
  });
});

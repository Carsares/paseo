import { describe, expect, it } from "vitest";
import {
  MentionAttachmentMetadataSchema,
  type MentionCandidate,
} from "@getpaseo/protocol/entity-mentions";
import type { UserComposerAttachment } from "@/attachments/types";
import { queueComposerMessage, type QueuedComposerMessage } from "@/composer/actions";
import { buildComposerBurstPayload } from "@/composer/attachments/submit";
import {
  MentionTargetComposerAttachmentSchema,
  appendMentionTargetAttachment,
  applyEntityMentionReplacement,
  applyEntityMentionSelection,
  createMentionTargetAttachment,
  cycleMentionTargetIdentity,
  describeMentionTargetAttachment,
  formatMentionDeliveryPolicy,
  formatMentionIdentity,
  formatMentionTargetSubtitle,
  hasValidMentionTokenAt,
  mentionTargetAttachmentToAgentAttachment,
  normalizeTextAndMentionAttachments,
  reconcileBurstPartMentions,
  reconcileBurstSegmentsMentions,
  reconcileMentionAttachmentsWithText,
  removeMentionTargetChip,
  routeMentionQuery,
  syncMentionAttachmentsWithTextEdit,
} from "./entity-mentions";

function makeCandidate(overrides: Partial<MentionCandidate> = {}): MentionCandidate {
  return {
    contactId: "contact-alice",
    displayName: "Alice",
    channel: "team-chat",
    targetType: "person",
    pluginId: "generic-messenger",
    operator: "send_message",
    identity: "user",
    identities: ["user", "bot"],
    subtitle: "Platform Engineering",
    deliveryPolicy: "always_confirm",
    ...overrides,
  };
}

describe("entity mentions", () => {
  describe("routeMentionQuery", () => {
    it("keeps file-only routing on old hosts without entityMentions capability", () => {
      expect(routeMentionQuery({ query: "alice", supportsEntityMentions: false })).toEqual({
        kind: "file_only",
        fileQuery: "alice",
      });
      expect(
        routeMentionQuery({ query: "file:src/app.ts", supportsEntityMentions: false }),
      ).toEqual({
        kind: "file_only",
        fileQuery: "file:src/app.ts",
      });
    });

    it("routes queries containing /, ./, or file: to workspace files only", () => {
      expect(routeMentionQuery({ query: "src/index.ts", supportsEntityMentions: true })).toEqual({
        kind: "file_only",
        fileQuery: "src/index.ts",
      });
      expect(routeMentionQuery({ query: "./README.md", supportsEntityMentions: true })).toEqual({
        kind: "file_only",
        fileQuery: "./README.md",
      });
      expect(
        routeMentionQuery({ query: "file:package.json", supportsEntityMentions: true }),
      ).toEqual({
        kind: "file_only",
        fileQuery: "package.json",
      });
      expect(routeMentionQuery({ query: "FILE:src/", supportsEntityMentions: true })).toEqual({
        kind: "file_only",
        fileQuery: "src/",
      });
    });

    it("routes ordinary and source-prefixed queries to concurrent entity + file search", () => {
      expect(routeMentionQuery({ query: "alice", supportsEntityMentions: true })).toEqual({
        kind: "combined",
        entityQuery: "alice",
        fileQuery: "alice",
      });
      expect(routeMentionQuery({ query: "chat:alice", supportsEntityMentions: true })).toEqual({
        kind: "combined",
        entityQuery: "chat:alice",
        fileQuery: "chat:alice",
      });
    });
  });

  describe("formatting and insertion", () => {
    it("formats delivery policy, identity, and chip subtitle", () => {
      expect(formatMentionDeliveryPolicy("always_confirm")).toBe("Always confirm");
      expect(formatMentionDeliveryPolicy("group_or_external_confirm")).toBe(
        "Confirm group/external",
      );
      expect(formatMentionDeliveryPolicy("preview_only")).toBe("Preview only");
      expect(formatMentionDeliveryPolicy(undefined)).toBeUndefined();

      expect(formatMentionIdentity("user")).toBe("User");
      expect(formatMentionIdentity("bot")).toBe("Bot");
      expect(formatMentionIdentity(undefined)).toBeUndefined();

      expect(formatMentionTargetSubtitle({ channel: "team-chat", identity: "user" })).toBe(
        "team-chat · User",
      );
      expect(formatMentionTargetSubtitle({ channel: "team-chat" })).toBe("team-chat");
    });

    it("inserts @displayName followed by a trailing space and returns exact token range", () => {
      expect(
        applyEntityMentionSelection({
          text: "Please notify @ali about the release",
          mention: { start: 14, end: 18, query: "ali" },
          displayName: "Alice",
        }),
      ).toEqual({
        text: "Please notify @Alice  about the release",
        insertedRange: { start: 14, end: 20 },
      });

      expect(
        applyEntityMentionReplacement({
          text: "Hi @al",
          mention: { start: 3, end: 6, query: "al" },
          displayName: "Alice Chen",
        }),
      ).toBe("Hi @Alice Chen ");
    });
  });

  describe("range-bound attachment lifecycle and serialization", () => {
    it("validates schema and serializes mention_target to structured text/plain attachment", () => {
      const chip = createMentionTargetAttachment(makeCandidate(), [{ start: 0, end: 6 }], "chip-1");
      expect(MentionTargetComposerAttachmentSchema.safeParse(chip).success).toBe(true);
      expect(describeMentionTargetAttachment(chip)).toBe("@Alice");

      const wire = mentionTargetAttachmentToAgentAttachment(chip);
      expect(wire.type).toBe("text");
      expect(wire.mimeType).toBe("text/plain");
      expect(wire.title).toBe("@Alice");
      expect(wire.text).toContain("@Alice");
      expect(wire.text).toContain("channel=team-chat");
      expect(wire.text).toContain("identity=user");
      expect(MentionAttachmentMetadataSchema.safeParse(wire.mention).success).toBe(true);
      expect(wire.mention).toEqual({
        contactId: "contact-alice",
        displayName: "Alice",
        channel: "team-chat",
        targetType: "person",
        pluginId: "generic-messenger",
        operator: "send_message",
        identity: "user",
        subtitle: "Platform Engineering",
        deliveryPolicy: "always_confirm",
      });
    });

    it("handles inserting a new same-name mention before an existing one without mis-binding", () => {
      const alexA = makeCandidate({ contactId: "a", displayName: "Alex", channel: "chat-a" });
      const alexB = makeCandidate({ contactId: "b", displayName: "Alex", channel: "chat-b" });

      // Start with alexB at [1, 6) in " @Alex "
      let text = " @Alex ";
      let attachments: UserComposerAttachment[] = [
        createMentionTargetAttachment(alexB, [{ start: 1, end: 6 }], "chip-b"),
      ];

      // User moves cursor to 0 and types "@al"
      const typedText = "@al @Alex ";
      attachments = syncMentionAttachmentsWithTextEdit({
        prevText: text,
        nextText: typedText,
        attachments,
        cursorIndex: 3,
      });
      text = typedText;
      expect(attachments[0]?.kind === "mention_target" ? attachments[0].ranges : []).toEqual([
        { start: 4, end: 9 },
      ]);

      // User selects alexA for [0, 3) -> "@Alex  @Alex "
      const selection = applyEntityMentionSelection({
        text,
        mention: { start: 0, end: 3, query: "al" },
        displayName: "Alex",
      });
      attachments = syncMentionAttachmentsWithTextEdit({
        prevText: text,
        nextText: selection.text,
        attachments,
        cursorIndex: selection.insertedRange.end + 1,
      });
      attachments = appendMentionTargetAttachment(
        attachments,
        alexA,
        selection.insertedRange,
        "chip-a",
      );
      text = selection.text;

      expect(text).toBe("@Alex  @Alex ");
      expect(attachments).toHaveLength(2);
      expect(
        attachments[0]?.kind === "mention_target"
          ? [attachments[0].id, attachments[0].ranges]
          : null,
      ).toEqual(["chip-b", [{ start: 7, end: 12 }]]);
      expect(
        attachments[1]?.kind === "mention_target"
          ? [attachments[1].id, attachments[1].ranges]
          : null,
      ).toEqual(["chip-a", [{ start: 0, end: 5 }]]);

      // Deleting chip-a removes only the leading "@Alex " and shifts chip-b back to [1, 6)
      const afterRemoveA = removeMentionTargetChip({ text, attachments, chipId: "chip-a" });
      expect(afterRemoveA.text).toBe(" @Alex ");
      expect(afterRemoveA.attachments).toHaveLength(1);
      expect(
        afterRemoveA.attachments[0]?.kind === "mention_target"
          ? [afterRemoveA.attachments[0].id, afterRemoveA.attachments[0].ranges]
          : null,
      ).toEqual(["chip-b", [{ start: 1, end: 6 }]]);
    });

    it("never pairs hand-typed same-name text when deleting a selected mention", () => {
      const alice = makeCandidate();
      // User hand-typed "@Alice and @al" then selected Alice for the second token
      const text = "@Alice and @Alice ";
      const attachments: UserComposerAttachment[] = [
        createMentionTargetAttachment(alice, [{ start: 11, end: 17 }], "chip-alice"),
      ];

      // Delete the selected second @Alice -> chip MUST disappear even though hand-typed @Alice stays
      const afterDeleteSelected = syncMentionAttachmentsWithTextEdit({
        prevText: text,
        nextText: "@Alice and ",
        attachments,
        cursorIndex: 11,
      });
      expect(afterDeleteSelected).toEqual([]);

      // Removing chip via X removes ONLY the selected token and leaves the hand-typed @Alice alone
      const afterRemoveChip = removeMentionTargetChip({
        text,
        attachments,
        chipId: "chip-alice",
      });
      expect(afterRemoveChip.text).toBe("@Alice and ");
      expect(afterRemoveChip.attachments).toEqual([]);
    });

    it("tracks repeated selections of the same contact separately from a different same-name contact", () => {
      const alexA = makeCandidate({ contactId: "a", displayName: "Alex", channel: "chat-a" });
      const alexB = makeCandidate({ contactId: "b", displayName: "Alex", channel: "chat-b" });

      const text = "@Alex @Alex @Alex ";
      let attachments: UserComposerAttachment[] = [];
      attachments = appendMentionTargetAttachment(
        attachments,
        alexA,
        { start: 0, end: 5 },
        "chip-a",
      );
      attachments = cycleMentionTargetIdentity(attachments, "chip-a"); // user -> bot
      // Second selection of alexA merges range and preserves toggled identity
      attachments = appendMentionTargetAttachment(
        attachments,
        alexA,
        { start: 6, end: 11 },
        "chip-a-2",
      );
      // Third selection is distinct contact alexB with same displayName
      attachments = appendMentionTargetAttachment(
        attachments,
        alexB,
        { start: 12, end: 17 },
        "chip-b",
      );

      expect(attachments).toHaveLength(2);
      expect(
        attachments[0]?.kind === "mention_target"
          ? {
              id: attachments[0].id,
              identity: attachments[0].mention.identity,
              ranges: attachments[0].ranges,
            }
          : null,
      ).toEqual({
        id: "chip-a",
        identity: "bot",
        ranges: [
          { start: 0, end: 5 },
          { start: 6, end: 11 },
        ],
      });

      // Deleting chip-a removes both of alexA's tokens and shifts alexB to [0, 5)
      const afterRemoveA = removeMentionTargetChip({ text, attachments, chipId: "chip-a" });
      expect(afterRemoveA.text).toBe("@Alex ");
      expect(afterRemoveA.attachments).toHaveLength(1);
      expect(
        afterRemoveA.attachments[0]?.kind === "mention_target"
          ? [afterRemoveA.attachments[0].id, afterRemoveA.attachments[0].ranges]
          : null,
      ).toEqual(["chip-b", [{ start: 0, end: 5 }]]);
    });

    it("uses cursor position to disambiguate deleting identical adjacent tokens and invalidates on ambiguity", () => {
      const alexA = makeCandidate({ contactId: "a", displayName: "Alex", channel: "chat-a" });
      const alexB = makeCandidate({ contactId: "b", displayName: "Alex", channel: "chat-b" });
      const prevText = "@Alex @Alex ";
      const attachments: UserComposerAttachment[] = [
        createMentionTargetAttachment(alexA, [{ start: 0, end: 5 }], "chip-a"),
        createMentionTargetAttachment(alexB, [{ start: 6, end: 11 }], "chip-b"),
      ];

      // Cursor at 0 => first "@Alex " was deleted => chip-a removed, chip-b shifted to [0, 5)
      const deletedFirst = syncMentionAttachmentsWithTextEdit({
        prevText,
        nextText: "@Alex ",
        attachments,
        cursorIndex: 0,
      });
      expect(deletedFirst).toHaveLength(1);
      expect(
        deletedFirst[0]?.kind === "mention_target"
          ? [deletedFirst[0].id, deletedFirst[0].ranges]
          : null,
      ).toEqual(["chip-b", [{ start: 0, end: 5 }]]);

      // Cursor at 6 => second "@Alex " was deleted => chip-b removed, chip-a kept at [0, 5)
      const deletedSecond = syncMentionAttachmentsWithTextEdit({
        prevText,
        nextText: "@Alex ",
        attachments,
        cursorIndex: 6,
      });
      expect(deletedSecond).toHaveLength(1);
      expect(
        deletedSecond[0]?.kind === "mention_target"
          ? [deletedSecond[0].id, deletedSecond[0].ranges]
          : null,
      ).toEqual(["chip-a", [{ start: 0, end: 5 }]]);

      // Without cursor, deleting one of two identical adjacent tokens is ambiguous -> both invalidate
      const ambiguous = syncMentionAttachmentsWithTextEdit({
        prevText,
        nextText: "@Alex ",
        attachments,
      });
      expect(ambiguous).toEqual([]);
    });

    it("treats cursorIndex as post-edit endpoint when pasting same-name plain text or @ before selected mention", () => {
      const alexA = makeCandidate({ contactId: "a", displayName: "Alex", channel: "chat-a" });
      const initialAttachments: UserComposerAttachment[] = [
        createMentionTargetAttachment(alexA, [{ start: 0, end: 5 }], "chip-a"),
      ];

      // Cursor moved to 0 and plain text "@Alex " pasted -> next="@Alex @Alex ", post-edit cursor=6
      const afterPrependPaste = syncMentionAttachmentsWithTextEdit({
        prevText: "@Alex ",
        nextText: "@Alex @Alex ",
        attachments: initialAttachments,
        cursorIndex: 6,
      });
      expect(afterPrependPaste).toHaveLength(1);
      expect(
        afterPrependPaste[0]?.kind === "mention_target" ? afterPrependPaste[0].ranges : null,
      ).toEqual([{ start: 6, end: 11 }]);

      // Deleting the original selected "@Alex " at [6, 12) removes the chip even though pasted "@Alex " remains
      const afterDeleteOriginal = syncMentionAttachmentsWithTextEdit({
        prevText: "@Alex @Alex ",
        nextText: "@Alex ",
        attachments: afterPrependPaste,
        cursorIndex: 6,
      });
      expect(afterDeleteOriginal).toEqual([]);

      // Inserting "@" at cursor 0 -> next="@@Alex ", post-edit cursor=1 shifts [0,5) to [1,6)
      const afterPrependAt = syncMentionAttachmentsWithTextEdit({
        prevText: "@Alex ",
        nextText: "@@Alex ",
        attachments: initialAttachments,
        cursorIndex: 1,
      });
      expect(afterPrependAt).toHaveLength(1);
      expect(
        afterPrependAt[0]?.kind === "mention_target" ? afterPrependAt[0].ranges : null,
      ).toEqual([{ start: 1, end: 6 }]);

      // Editing before the selected characters leaves the explicit binding intact.
      const afterPrependWordChar = syncMentionAttachmentsWithTextEdit({
        prevText: "@Alex ",
        nextText: "a@Alex ",
        attachments: initialAttachments,
        cursorIndex: 1,
      });
      expect(afterPrependWordChar).toEqual([
        { ...initialAttachments[0], ranges: [{ start: 1, end: 6 }] },
      ]);
    });

    it.each(["，帮我看下", "测试", "test"])("preserves a selected contact next to %s", (suffix) => {
      const chip = createMentionTargetAttachment(makeCandidate({ displayName: "莫磊" }), [
        { start: 0, end: 3 },
      ]);
      const nextText = `@莫磊${suffix}`;
      const afterDeletingSpace = syncMentionAttachmentsWithTextEdit({
        prevText: `@莫磊 ${suffix}`,
        nextText,
        attachments: [chip],
        cursorIndex: 3,
        prevSelection: { start: 4, end: 4 },
      });
      expect(afterDeletingSpace).toEqual([chip]);
      expect(
        normalizeTextAndMentionAttachments({ text: nextText, attachments: afterDeletingSpace }),
      ).toEqual({
        text: nextText,
        attachments: [chip],
      });

      const shifted = syncMentionAttachmentsWithTextEdit({
        prevText: nextText,
        nextText: `hi${nextText}`,
        attachments: afterDeletingSpace,
        cursorIndex: 2,
        prevSelection: { start: 0, end: 0 },
      });
      expect(shifted).toEqual([{ ...chip, ranges: [{ start: 2, end: 5 }] }]);
      expect(
        syncMentionAttachmentsWithTextEdit({
          prevText: `hi${nextText}`,
          nextText: `hi@莫${suffix}`,
          attachments: shifted,
          cursorIndex: 4,
          prevSelection: { start: 5, end: 5 },
        }),
      ).toEqual([]);
    });

    it("removes only a chip's bound text and shifts the other contact and selection", () => {
      const first = createMentionTargetAttachment(makeCandidate({ displayName: "莫磊" }), [
        { start: 0, end: 3 },
      ]);
      const second = createMentionTargetAttachment(makeCandidate({ contactId: "other" }), [
        { start: 6, end: 12 },
      ]);
      expect(
        removeMentionTargetChip({
          text: "@莫磊测试 @AliceHello",
          attachments: [first, second],
          chipId: first.id,
          selection: { start: 4, end: 4 },
        }),
      ).toEqual({
        text: "测试 @AliceHello",
        attachments: [{ ...second, ranges: [{ start: 3, end: 9 }] }],
        selection: { start: 1, end: 1 },
      });
    });

    it("invalidates mentions replaced by prefix-equivalent selection replacement and contradictory cursors", () => {
      const alexA = makeCandidate({ contactId: "a", displayName: "Alex", channel: "chat-a" });
      const alexB = makeCandidate({ contactId: "b", displayName: "Alex", channel: "chat-b" });
      const fileAttachment: UserComposerAttachment = {
        kind: "workspace_file",
        path: "src/app.ts",
        selection: { kind: "whole_file" },
      };
      const attachments: UserComposerAttachment[] = [
        fileAttachment,
        createMentionTargetAttachment(alexA, [{ start: 0, end: 5 }], "chip-a"),
        createMentionTargetAttachment(alexB, [{ start: 6, end: 11 }], "chip-b"),
      ];

      // Selecting the full "@Alex @Alex " and pasting "@Alex hi " shares prefix "@Alex ",
      // but prevSelection=[0,12) proves chip-a was replaced and must invalidate.
      const afterFullReplace = syncMentionAttachmentsWithTextEdit({
        prevText: "@Alex @Alex ",
        nextText: "@Alex hi ",
        attachments,
        cursorIndex: 9,
        prevSelection: { start: 0, end: 12 },
      });
      expect(afterFullReplace).toEqual([fileAttachment]);

      // Selecting only the first "@Alex " [0,6) and pasting "@Alex  " invalidates chip-a and shifts chip-b
      const afterFirstReplace = syncMentionAttachmentsWithTextEdit({
        prevText: "@Alex @Alex ",
        nextText: "@Alex  @Alex ",
        attachments,
        cursorIndex: 7,
        prevSelection: { start: 0, end: 6 },
      });
      expect(afterFirstReplace).toHaveLength(2);
      expect(afterFirstReplace[0]).toBe(fileAttachment);
      expect(
        afterFirstReplace[1]?.kind === "mention_target"
          ? [afterFirstReplace[1].id, afterFirstReplace[1].ranges]
          : null,
      ).toEqual(["chip-b", [{ start: 7, end: 12 }]]);

      // Contradictory cursorIndex (unchanged suffix does not match) conservatively drops mentions only
      const afterContradictoryCursor = syncMentionAttachmentsWithTextEdit({
        prevText: "@Alex foo",
        nextText: "@Alex bar",
        attachments: [
          fileAttachment,
          createMentionTargetAttachment(alexA, [{ start: 0, end: 5 }], "chip-a"),
        ],
        cursorIndex: 3,
      });
      expect(afterContradictoryCursor).toEqual([fileAttachment]);
    });

    it("normalizes leading whitespace/newlines together with mention ranges across send, queue, and burst", () => {
      const aliceChip = createMentionTargetAttachment(
        makeCandidate(),
        [{ start: 3, end: 9 }],
        "chip-alice",
      );

      // Direct normalization shifts [3, 9) -> [0, 6) for " \n @Alice  "
      const normalized = normalizeTextAndMentionAttachments({
        text: " \n @Alice  ",
        attachments: [aliceChip],
      });
      expect(normalized.text).toBe("@Alice");
      expect(normalized.attachments).toHaveLength(1);
      expect(
        normalized.attachments[0]?.kind === "mention_target"
          ? normalized.attachments[0].ranges
          : null,
      ).toEqual([{ start: 0, end: 6 }]);

      // Idempotent on already-normalized text
      const normalizedAgain = normalizeTextAndMentionAttachments(normalized);
      expect(normalizedAgain.text).toBe("@Alice");
      expect(normalizedAgain.attachments).toEqual(normalized.attachments);

      // queueComposerMessage normalizes untrimmed text + ranges so recall and send stay aligned
      let queueMap = new Map<string, QueuedComposerMessage[]>();
      const queued = queueComposerMessage({
        agentId: "agent-1",
        text: " \n @Alice  ",
        attachments: [aliceChip],
        queue: {
          read: (id) => queueMap.get(id) ?? [],
          write: (updater) => {
            queueMap = updater(queueMap);
          },
        },
      });
      expect(queued.queued?.text).toBe("@Alice");
      expect(
        queued.queued?.attachments[0]?.kind === "mention_target"
          ? queued.queued.attachments[0].ranges
          : null,
      ).toEqual([{ start: 0, end: 6 }]);
      expect(
        reconcileMentionAttachmentsWithText(queued.queued!.text, queued.queued!.attachments),
      ).toHaveLength(1);

      // Multi-part burst payload shifts mention ranges into the combined Part 1/Part 2 text
      const burstPayload = buildComposerBurstPayload(
        [{ id: "seg-1", text: " \n @Alice ", attachments: [aliceChip] }],
        { text: "Follow up", attachments: [] },
      );
      expect(burstPayload.count).toBe(2);
      expect(
        reconcileMentionAttachmentsWithText(burstPayload.text, burstPayload.attachments),
      ).toHaveLength(1);
    });

    it("validates exact ranges and drops stale or unbacked mention ranges on draft restore", () => {
      expect(hasValidMentionTokenAt("alice@Alice", { start: 5, end: 11 }, "Alice")).toBe(true);
      expect(hasValidMentionTokenAt("@Alicex", { start: 0, end: 6 }, "Alice")).toBe(true);
      expect(hasValidMentionTokenAt("@Alicex", { start: 0, end: 7 }, "Alice")).toBe(false);
      expect(hasValidMentionTokenAt("Ping @Alice,", { start: 5, end: 11 }, "Alice")).toBe(true);

      const validChip = createMentionTargetAttachment(
        makeCandidate(),
        [{ start: 5, end: 11 }],
        "ok",
      );
      const emptyRangeChip = createMentionTargetAttachment(
        makeCandidate({ contactId: "stale" }),
        [],
        "empty",
      );
      const wrongOffsetChip = createMentionTargetAttachment(
        makeCandidate({ contactId: "wrong" }),
        [{ start: 0, end: 6 }],
        "wrong",
      );

      const reconciled = reconcileMentionAttachmentsWithText("Ping @Aliceplease", [
        validChip,
        emptyRangeChip,
        wrongOffsetChip,
      ]);
      expect(reconciled).toEqual([validChip]);
    });

    it("reconciles burst segments and prevents stale mention authorizations in burst payload", () => {
      const aliceChip = createMentionTargetAttachment(
        makeCandidate(),
        [{ start: 5, end: 11 }],
        "chip-alice",
      );
      const bobChip = createMentionTargetAttachment(
        makeCandidate({ contactId: "bob", displayName: "Bob" }),
        [{ start: 0, end: 4 }],
        "chip-bob",
      );

      // Editing staged burst segment to remove @Alice drops chip-alice
      const afterSegmentEdit = syncMentionAttachmentsWithTextEdit({
        prevText: "Ping @Alice about release",
        nextText: "Ping about release",
        attachments: [aliceChip],
      });
      expect(afterSegmentEdit).toEqual([]);

      // Defense in depth: buildComposerBurstPayload strips any stale mention attachments
      // and shifts surviving mention ranges into the combined multi-part prompt text.
      const payload = buildComposerBurstPayload(
        [{ id: "seg-1", text: "Edited without mention", attachments: [aliceChip] }],
        { text: "@Bob please check", attachments: [bobChip] },
      );
      expect(payload.attachments).toHaveLength(1);
      expect(payload.attachments[0]).toMatchObject({
        ...bobChip,
        ranges: [{ start: 40, end: 44 }],
      });
      expect(payload.text.slice(40, 44)).toBe("@Bob");
      expect(reconcileMentionAttachmentsWithText(payload.text, payload.attachments)).toEqual(
        payload.attachments,
      );

      // Helper utilities reconcile parts and segments consistently
      expect(
        reconcileBurstPartMentions({ text: "No mention", attachments: [aliceChip] }).attachments,
      ).toEqual([]);
      expect(
        reconcileBurstSegmentsMentions([
          { id: "1", text: "No mention", attachments: [aliceChip] },
        ])[0]?.attachments,
      ).toEqual([]);
    });
  });
});

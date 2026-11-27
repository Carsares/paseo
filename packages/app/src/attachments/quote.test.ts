import { describe, expect, it } from "vitest";
import { createAgentSourceGrouping } from "@/agent-stream/agent-interactions";
import { createQuoteAwareDraftStorage } from "@/stores/draft-store/quote-persistence";
import { DraftStoreStateSchema, toDraftInputIfReady } from "@/stores/draft-store/state";
import {
  appendQuoteAttachment,
  composePromptTextWithQuotes,
  createQuoteAttachment,
  formatQuoteAsMarkdownBlockquote,
  normalizeQuoteText,
  resolveReplyQuoteSource,
} from "./quote";
import type { UserComposerAttachment } from "./types";

describe("quote attachments", () => {
  it("normalizes line endings and removes blank edge lines while keeping indentation", () => {
    expect(normalizeQuoteText(" \r\n\t\r  first  \r\n\r\n\tsecond\r  ")).toBe(
      "  first  \n\n\tsecond",
    );
    expect(normalizeQuoteText("\r\n  \t\r")).toBe("");
    expect(createQuoteAttachment({ id: "quote-1", text: "\n  example\n" })).toEqual({
      kind: "quote",
      id: "quote-1",
      text: "  example",
    });
  });

  it("appends each selection independently and ignores blank selections", () => {
    const current: readonly UserComposerAttachment[] = Object.freeze([
      createQuoteAttachment({ id: "first", text: "same passage" }),
    ]);
    expect(appendQuoteAttachment(current, " \n\t ")).toEqual(current);
    const second = appendQuoteAttachment(current, "\r\nsame passage\n");
    expect(second).toEqual([
      current[0],
      { kind: "quote", id: expect.any(String), text: "same passage" },
    ]);
    expect(second[1]).not.toHaveProperty("id", "first");
    expect(appendQuoteAttachment(second, "same passage")[2]).not.toEqual(second[1]);
  });

  it("quotes every line including empty lines and fenced code", () => {
    const text = ["Intro:", "", "```ts", "  const a = 1;", "```"].join("\n");
    expect(formatQuoteAsMarkdownBlockquote(text)).toBe(
      "> Intro:\n>\n> ```ts\n>   const a = 1;\n> ```",
    );
  });

  it("places ordered quotes before the prompt and supports quote-only messages", () => {
    const attachments: UserComposerAttachment[] = [
      createQuoteAttachment({ id: "first", text: "First" }),
      { kind: "workspace_file", path: "a.ts", selection: { kind: "whole_file" } },
      { kind: "quote", id: "blank", text: "\r\n\t " },
      createQuoteAttachment({ id: "second", text: "Second\n\n  line" }),
    ];
    const block = "> First\n\n> Second\n>\n>   line";
    expect(composePromptTextWithQuotes("  Compare these. \n", attachments)).toBe(
      block + "\n\nCompare these.",
    );
    expect(composePromptTextWithQuotes(" \t ", attachments)).toBe(block);
    expect(composePromptTextWithQuotes("  Unchanged. \n", attachments.slice(1, 3))).toBe(
      "  Unchanged. \n",
    );
  });

  it("keeps attributed quote metadata on a single line and preserves the full original body", () => {
    const attributed = createQuoteAttachment({
      text: "源文第一行\n\n  第二行\n> 最后一句",
      label: "评审\n第二行\u2028标题",
      topicKey: "task:T-8",
      rootMessageId: "root-8",
      taskId: "T-8",
      sourceMessageId: "report-8",
      sourceTitle: "Author",
    });
    const plain = createQuoteAttachment({ text: "Plain quote", label: "Quote selection" });
    expect(composePromptTextWithQuotes("Compare them.", [plain, attributed])).toBe(
      [
        "> Plain quote",
        '> Quoted source (context only): {"topicKey":"task:T-8","rootMessageId":"root-8","taskId":"T-8","sourceMessageId":"report-8","label":"评审\\n第二行\\u2028标题"}\n>\n> 源文第一行\n>\n>   第二行\n> > 最后一句',
        "Compare them.",
      ].join("\n\n"),
    );
    expect(composePromptTextWithQuotes("Compare them.", [plain, attributed], "blockquote")).toBe(
      "> Plain quote\n\n> 源文第一行\n>\n>   第二行\n> > 最后一句\n\nCompare them.",
    );
  });

  it("keeps a message ID without a topic or a label that implies authorship", () => {
    const text = "First line\n\n  second line\n> final line";
    const [quote] = appendQuoteAttachment([], text, "Quote reply", {
      sourceMessageId: " reply-17 ",
    });
    expect(composePromptTextWithQuotes("Continue.", [quote!])).toBe(
      '> Quoted source (context only): {"sourceMessageId":"reply-17"}\n>\n> First line\n>\n>   second line\n> > final line\n\nContinue.',
    );
  });

  it("quotes a reply ID only when every contributing row identifies the same message", () => {
    const first = { sourceMessageId: "reply-1", sourceTitle: "Reviewer" };
    const second = { sourceMessageId: "reply-2", sourceTitle: "Reviewer" };
    expect(resolveReplyQuoteSource([first])).toEqual(first);
    expect(resolveReplyQuoteSource([first, first])).toEqual(first);
    expect(resolveReplyQuoteSource([first, second])).toEqual({ sourceTitle: "Reviewer" });
    expect(resolveReplyQuoteSource([first, { ...second, sourceTitle: "Tester" }])).toBeUndefined();
    expect(resolveReplyQuoteSource([first, undefined])).toBeUndefined();
    expect(resolveReplyQuoteSource([undefined, first])).toBeUndefined();
  });

  it.each([
    ["paseo-agent-message:report-81", "report-81"],
    ["plain-tool-call", undefined],
    ["paseo-agent-message:", undefined],
  ])("only uses an original report ID from the daemon envelope (%s)", (callId, expected) => {
    const rowId = "agent_tool_turn:receiver/paseo-agent-message%3Areport-81";
    const { history } = createAgentSourceGrouping()(
      [
        {
          kind: "tool_call",
          id: rowId,
          timestamp: new Date(0),
          turnId: "receiver",
          payload: {
            source: "agent",
            data: {
              provider: "codex",
              callId,
              name: "agent_message",
              status: "completed",
              error: null,
              detail: { type: "unknown", input: null, output: null },
              agentMessage: {
                event: "message",
                sender: { id: "child", title: "Reviewer" },
                text: "Report",
              },
            },
          },
        },
      ],
      [],
    );
    const report = history.get(rowId)?.sources[0];
    expect(report?.text).toBe("Report");
    expect(report?.sourceMessageId).toBe(expected);
  });

  it("restores the author's title and full text through the stored draft without a topic or ID", async () => {
    const backing = new Map<string, string>();
    const storage = createQuoteAwareDraftStorage({
      getItem: (key) => backing.get(key) ?? null,
      setItem: (key, value) => {
        backing.set(key, value);
      },
      removeItem: (key) => {
        backing.delete(key);
      },
    });
    const quote = createQuoteAttachment({
      id: "review",
      text: "Full reply\n\n  Last line",
      label: "Quote reply",
      sourceTitle: " Reviewer\u2028Team ",
    });
    const code = createQuoteAttachment({
      id: "code",
      text: "\n~~~ts\n  const done = true;\n~~~\n",
      label: "12345678",
      sourceAgentId: "12345678-full-source-agent-id",
    });
    await storage.setItem("test-drafts", {
      state: {
        drafts: {
          review: {
            input: { text: "Continue.", attachments: [quote, code] },
            lifecycle: "active",
            updatedAt: 1,
            version: 1,
          },
        },
      },
    });
    const draft = await storage.getItem("test-drafts");
    const { drafts } = DraftStoreStateSchema.parse({
      drafts: draft?.state.drafts,
      createModalDraft: null,
    });
    const restored = toDraftInputIfReady(drafts.review);
    expect(restored).toEqual({
      text: "Continue.",
      attachments: [quote, code],
    });
    expect(composePromptTextWithQuotes(restored!.text, restored!.attachments)).toBe(
      [
        '> Quoted source (context only): {"sourceTitle":"Reviewer\\u2028Team"}\n>\n> Full reply\n>\n>   Last line',
        '> Quoted source (context only): {"sourceAgentId":"12345678-full-source-agent-id"}\n>\n> ~~~ts\n>   const done = true;\n> ~~~',
        "Continue.",
      ].join("\n\n"),
    );
  });
});

describe("quote attachment label", () => {
  it("stores a trimmed label and omits the field when there is none", () => {
    expect(createQuoteAttachment({ id: "a", text: "x", label: " Reviewer " })).toEqual({
      kind: "quote",
      id: "a",
      text: "x",
      label: "Reviewer",
    });
    expect("label" in createQuoteAttachment({ id: "b", text: "x" })).toBe(false);
    expect("label" in createQuoteAttachment({ id: "c", text: "x", label: "  " })).toBe(false);
  });

  it("appends a labeled quote", () => {
    const [quote] = appendQuoteAttachment([], "text", "Quote reply");
    expect(quote).toMatchObject({ kind: "quote", text: "text", label: "Quote reply" });
  });

  it("preserves optional topic source metadata and omits blank fields for backward compatibility", () => {
    expect(
      createQuoteAttachment({
        id: "t1",
        text: "Investigate timeout",
        label: "Network Lead",
        topicKey: " task:T-12 ",
        rootMessageId: " msg-root-1 ",
        taskId: " T-12 ",
        sourceMessageId: " rep-1 ",
      }),
    ).toEqual({
      kind: "quote",
      id: "t1",
      text: "Investigate timeout",
      label: "Network Lead",
      topicKey: "task:T-12",
      rootMessageId: "msg-root-1",
      taskId: "T-12",
      sourceMessageId: "rep-1",
    });

    const plain = createQuoteAttachment({
      id: "t2",
      text: "Plain quote",
      topicKey: "   ",
      taskId: "",
    });
    expect(plain).toEqual({ kind: "quote", id: "t2", text: "Plain quote" });
    expect("topicKey" in plain).toBe(false);
    expect("taskId" in plain).toBe(false);
    expect("rootMessageId" in plain).toBe(false);
    expect("sourceMessageId" in plain).toBe(false);

    const [appended] = appendQuoteAttachment([], "From topic", "Lead", {
      topicKey: "msg:m-42",
      rootMessageId: "m-42",
      sourceMessageId: "a-42",
    });
    expect(appended).toMatchObject({
      kind: "quote",
      text: "From topic",
      label: "Lead",
      topicKey: "msg:m-42",
      rootMessageId: "m-42",
      sourceMessageId: "a-42",
    });
  });
});

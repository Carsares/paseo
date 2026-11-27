import { describe, expect, it } from "vitest";
import { composePromptTextWithQuotes, createQuoteAttachment } from "@/attachments/quote";
import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import { buildComposerBurstPayload, splitComposerAttachmentsForSubmit } from "./submit";

function imageMetadata(id: string): AttachmentMetadata {
  return {
    id,
    fileName: `${id}.png`,
    mimeType: "image/png",
    storageType: "web-indexeddb",
    storageKey: id,
    createdAt: 1,
  };
}

function upload(fileName: string, mimeType: string): Extract<ComposerAttachment, { kind: "file" }> {
  return {
    kind: "file",
    attachment: {
      type: "uploaded_file",
      id: fileName,
      path: `/uploads/${fileName}`,
      fileName,
      mimeType,
      size: 32,
    },
  };
}

function history(agentId: string): Extract<ComposerAttachment, { kind: "chat_history" }> {
  return {
    kind: "chat_history",
    id: agentId,
    attachment: {
      type: "text",
      mimeType: "text/plain",
      title: `History of ${agentId}`,
      contextKind: "chat_history",
      text: "Earlier messages",
    },
    source: { serverId: "host", agentId },
  };
}

describe("buildComposerBurstPayload", () => {
  it("uses positions from the submitted groups and keeps quotes in their original parts", () => {
    const image = { kind: "image", metadata: imageMetadata("diagram") } as const;
    const file = upload("notes.pdf", "application/pdf");
    const firstHistory = history("main");
    const secondHistory = history("side");
    const screenshot = imageMetadata("save-button");
    const element: Extract<ComposerAttachment, { kind: "browser_element" }> = {
      kind: "browser_element",
      attachment: {
        url: "https://example.com",
        selector: ".save",
        tag: "button",
        text: "Save",
        outerHTML: '<button class="save">Save</button>',
        computedStyles: {},
        boundingRect: { x: 0, y: 0, width: 40, height: 32 },
        reactSource: null,
        parentChain: [],
        children: [],
        screenshot,
        formatted: "Captured save button",
      },
    };
    const workspaceFile = {
      kind: "workspace_file",
      path: "src/dialog.ts",
      selection: { kind: "whole_file" },
    } as const;
    const result = buildComposerBurstPayload<ComposerAttachment>(
      [
        {
          id: "one",
          text: "Read this.",
          attachments: [
            firstHistory,
            image,
            file,
            { kind: "quote", id: "review", text: "\r\nReview note\r\n\r\nsecond line\r\n" },
          ],
        },
        {
          id: "two",
          text: "",
          attachments: [{ kind: "quote", id: "only", text: "A quote alone" }],
        },
      ],
      { text: "Compare that.", attachments: [element, secondHistory, workspaceFile] },
    );

    expect(result.count).toBe(3);
    expect(result.text.split(/\n\n(?=Part \d+:)/)).toEqual([
      [
        "Part 1:\n> Review note\n>\n> second line",
        "Read this.",
        '- Chat history context #1: "History of main"\n- Image #1: "diagram.png"\n- Other attachment #1: "notes.pdf"',
      ].join("\n\n"),
      "Part 2:\n> A quote alone",
      [
        "Part 3:\nCompare that.",
        '- Image #2: "save-button.png"\n- Other attachment #2: "Browser element · button"\n- Chat history context #2: "History of side"\n- Other attachment #3: "src/dialog.ts"',
      ].join("\n\n"),
    ]);
    expect(result.attachments).toEqual([
      firstHistory,
      image,
      file,
      element,
      secondHistory,
      workspaceFile,
    ]);
    expect(composePromptTextWithQuotes(result.text, result.attachments)).toBe(result.text);

    const wire = splitComposerAttachmentsForSubmit(result.attachments);
    expect(wire.images).toEqual([image.metadata, screenshot]);
    expect(wire.attachments).toEqual([
      {
        ...firstHistory.attachment,
        forkContext: { sourceServerId: "host", sourceAgentId: "main" },
      },
      file.attachment,
      {
        type: "text",
        mimeType: "text/plain",
        title: "Browser element · button",
        text: element.attachment.formatted,
      },
      {
        ...secondHistory.attachment,
        forkContext: { sourceServerId: "host", sourceAgentId: "side" },
      },
      expect.objectContaining({
        type: "text",
        title: "dialog.ts",
        text: "Workspace file: src/dialog.ts",
      }),
    ]);
  });

  it("numbers supported uploaded image files among native images only on topic threads", () => {
    const svgFile = upload("drawing.svg", "image/svg+xml");
    const gifFile = upload("recording.gif", "IMAGE/GIF; charset=binary");
    const local = {
      kind: "image",
      metadata: { ...imageMetadata("local"), fileName: null },
    } as const;
    const pdfFile = upload("steps.pdf", "application/pdf");
    const segments = [{ id: "one", text: "Look.", attachments: [gifFile, svgFile] }];
    const tail = { text: "", attachments: [local, pdfFile] };
    const topic = buildComposerBurstPayload(segments, tail, { profile: "topic-thread" });
    const ordinary = buildComposerBurstPayload(segments, tail);

    expect(topic.text).toContain(
      '- Image #1: "recording.gif"\n- Other attachment #1: "drawing.svg"',
    );
    expect(topic.text).toContain(
      '- Image #2: "image-local.png"\n- Other attachment #2: "steps.pdf"',
    );
    expect(ordinary.text).toContain(
      '- Other attachment #1: "recording.gif"\n- Other attachment #2: "drawing.svg"',
    );
    expect(ordinary.text).toContain('- Image #1: "local"\n- Other attachment #3: "steps.pdf"');
    expect(topic.attachments).toEqual(ordinary.attachments);
    expect(splitComposerAttachmentsForSubmit(topic.attachments)).toEqual({
      images: [local.metadata],
      attachments: [gifFile.attachment, svgFile.attachment, pdfFile.attachment],
    });
  });

  it("uses plain quotes for topic Burst and source metadata for ordinary Burst", () => {
    const segments = [
      {
        id: "one",
        text: "First note.",
        attachments: [
          createQuoteAttachment({
            id: "topic-quote",
            text: "Topic reply\n\n  detail",
            label: "Reviewer",
            topicKey: "msg:root",
            rootMessageId: "root",
            sourceMessageId: "topic-reply",
          }),
        ],
      },
    ];
    const tail = {
      text: "Second note.",
      attachments: [
        createQuoteAttachment({
          id: "ordinary-quote",
          text: "Independent report",
          label: "Quote reply",
          sourceMessageId: "report",
          sourceTitle: "Tester",
        }),
      ],
    };

    expect(buildComposerBurstPayload(segments, tail, { quoteFormat: "blockquote" })).toEqual({
      count: 2,
      attachments: [],
      text: "Part 1:\n> Topic reply\n>\n>   detail\n\nFirst note.\n\nPart 2:\n> Independent report\n\nSecond note.",
    });
    expect(buildComposerBurstPayload(segments, tail)).toEqual({
      count: 2,
      attachments: [],
      text: [
        'Part 1:\n> Quoted source (context only): {"topicKey":"msg:root","rootMessageId":"root","sourceMessageId":"topic-reply","label":"Reviewer"}\n>\n> Topic reply\n>\n>   detail\n\nFirst note.',
        'Part 2:\n> Quoted source (context only): {"sourceMessageId":"report","sourceTitle":"Tester"}\n>\n> Independent report\n\nSecond note.',
      ].join("\n\n"),
    });
  });

  it("keeps verified-reply images in order and doesn't count non-deliverable parts", () => {
    const first = { kind: "image", metadata: imageMetadata("first") } as const;
    const second = { kind: "image", metadata: imageMetadata("second") } as const;
    const segments = [
      { id: "first", text: "", attachments: [first] },
      {
        id: "blank",
        text: "",
        attachments: [{ kind: "quote", id: "empty", text: "\n " } as const],
      },
    ];
    const result = buildComposerBurstPayload<ComposerAttachment>(segments, {
      text: "Follow up.",
      attachments: [second],
    });

    expect(result.count).toBe(2);
    expect(result.text).toBe(
      'Part 1:\n\n- Image #1: "first.png"\n\nPart 2:\nFollow up.\n\n- Image #2: "second.png"',
    );
    expect(splitComposerAttachmentsForSubmit(result.attachments)).toEqual({
      images: [first.metadata, second.metadata],
      attachments: [],
    });
  });

  it("returns single-part text and quotes untouched for the existing submit path", () => {
    const quote = { kind: "quote", id: "quote", text: "Reviewer" } as const;
    const single = { text: " Follow up. ", attachments: [quote] };
    const result = buildComposerBurstPayload([{ id: "one", ...single }], {
      text: "\n",
      attachments: [],
    });

    expect(result).toEqual({ ...single, count: 1 });
    expect(composePromptTextWithQuotes(result.text, result.attachments)).toBe(
      "> Reviewer\n\nFollow up.",
    );
  });
});

import type { ComposerAttachment } from "@/attachments/types";
import { composePromptTextWithQuotes, type QuotePromptFormat } from "@/attachments/quote";
import type { BurstInput, BurstSegment } from "@/composer/burst/model";
import type { ImageAttachment } from "@/composer/types";
import {
  isWorkspaceAttachment,
  workspaceAttachmentToSubmitAttachment,
} from "@/attachments/workspace-attachment-utils";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import {
  buildForgeAttachmentFromSearchItem,
  buildLegacyGitHubAttachmentFromSearchItem,
} from "@/utils/review-attachments";
import { workspaceFileAttachmentToAgentAttachment } from "@/attachments/workspace-file";
import {
  describeMentionTargetAttachment,
  mentionTargetAttachmentToAgentAttachment,
  reconcileBurstPartMentions,
  reconcileBurstSegmentsMentions,
  shiftMentionAttachmentRanges,
} from "@/composer/entity-mentions";
import { pluginResourceAttachmentToAgentAttachment } from "@/plugins/attachments";

export type ComposerAttachmentSubmitFormat = "forge" | "legacy-github";

export function describeBurstAttachment(attachment: ComposerAttachment): string {
  switch (attachment.kind) {
    case "image":
      return attachment.metadata.fileName || attachment.metadata.id;
    case "file":
      return attachment.attachment.fileName;
    case "workspace_file":
      return attachment.path;
    case "quote":
      return attachment.label || attachment.text.trim().split("\n", 1)[0].slice(0, 80);
    case "mention_target":
      return describeMentionTargetAttachment(attachment);
    case "plugin_resource":
      return attachment.item.title;
    case "browser_element":
      return attachment.attachment.selector;
    case "review":
      return attachment.attachment.cwd;
    case "chat_history":
      return attachment.source.agentId;
    case "forge.change_request_comment":
    case "forge.change_request_review":
    case "forge.change_request_check":
    case "github.pull_request_comment":
    case "github.pull_request_review":
    case "github.pull_request_check":
      return attachment.title;
    default:
      return attachment.item.title;
  }
}

interface SplitComposerAttachmentsOptions {
  format?: ComposerAttachmentSubmitFormat;
}

interface ComposerBurstPayloadOptions extends SplitComposerAttachmentsOptions {
  quoteFormat?: QuotePromptFormat;
  /** Topic thread replies upload inline images and decode supported image files as image blocks. */
  profile?: "topic-thread";
}

const BURST_GROUP_LABELS = {
  history: "Chat history context",
  image: "Image",
  attachment: "Other attachment",
} as const;

interface BurstAttachmentReference {
  group: keyof typeof BURST_GROUP_LABELS;
  name: string;
}

function topicThreadDecodesFileAsImage(mimeType: string): boolean {
  // Match the MIME types in resolveTopicPromptAttachments on the host.
  const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  return ["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"].some(
    (type) => type === normalized,
  );
}

function describeWireAttachment(
  wire: AgentAttachment,
  original: ComposerAttachment,
  options: ComposerBurstPayloadOptions,
): BurstAttachmentReference {
  if (wire.type === "uploaded_file") {
    const isImage =
      options.profile === "topic-thread" && topicThreadDecodesFileAsImage(wire.mimeType);
    return { group: isImage ? "image" : "attachment", name: wire.fileName };
  }
  if (wire.type === "text" && wire.contextKind === "chat_history") {
    return { group: "history", name: wire.title || describeBurstAttachment(original) };
  }
  if (original.kind === "workspace_file") {
    return { group: "attachment", name: original.path };
  }
  return {
    group: "attachment",
    name: "title" in wire && wire.title ? wire.title : describeBurstAttachment(original),
  };
}

function describeWireImage(image: ImageAttachment, options: ComposerBurstPayloadOptions): string {
  if (options.profile !== "topic-thread") return image.fileName || image.id;
  const extension = image.mimeType.split("/")[1] ?? "png";
  return image.fileName?.trim() || `image-${image.id}.${extension}`;
}

function describeDeliveredAttachment(
  attachment: ComposerAttachment,
  options: ComposerBurstPayloadOptions,
): BurstAttachmentReference[] {
  const wire = splitComposerAttachmentsForSubmit([attachment], options);
  return [
    ...wire.images.map((image) => ({
      group: "image" as const,
      name: describeWireImage(image, options),
    })),
    ...wire.attachments.map((value) => describeWireAttachment(value, attachment, options)),
  ];
}

function singleBurstPayload<A>(part: BurstInput<A> | undefined) {
  return {
    text: part?.text ?? "",
    attachments: [...(part?.attachments ?? [])],
    count: part ? 1 : 0,
  };
}

function resolveBurstPartTextShift(input: {
  partText: string;
  body: string;
  partOffset: number;
  headingLength: number;
}): number {
  if (!input.body.trim()) return 0;
  const bodyStart = input.partOffset + input.headingLength + 1;
  if (input.body === input.partText) {
    return bodyStart;
  }
  const leadingTrim = input.partText.length - input.partText.trimStart().length;
  const trimmedBodyOffset = input.body.length - input.partText.trim().length;
  return bodyStart + trimmedBodyOffset - leadingTrim;
}

export function buildComposerBurstPayload<A extends ComposerAttachment>(
  segments: readonly BurstSegment<A>[],
  tail: BurstInput<A>,
  options: ComposerBurstPayloadOptions = {},
): { text: string; attachments: A[]; count: number } {
  const reconciledSegments = reconcileBurstSegmentsMentions(segments);
  const reconciledTail = reconcileBurstPartMentions(tail);
  const parts = [...reconciledSegments, reconciledTail].filter(
    (part) => part.text.trim() || part.attachments.length,
  );
  if (parts.length <= 1) return singleBurstPayload(parts[0]);

  const deliveredParts = parts.flatMap((part) => {
    const body = composePromptTextWithQuotes(part.text, part.attachments, options.quoteFormat);
    const delivered = part.attachments.flatMap((attachment) => {
      const references = describeDeliveredAttachment(attachment, options);
      return references.length ? [{ attachment, references }] : [];
    });
    return body.trim() || delivered.length ? [{ part, body, delivered }] : [];
  });
  if (deliveredParts.length <= 1) return singleBurstPayload(deliveredParts[0]?.part);

  // The host builds the prompt in groups: history, body, images, then other attachments.
  // Positions are one-based within each group, including images decoded from topic thread uploads.
  const positions = { history: 0, image: 0, attachment: 0 };
  const attachments: A[] = [];
  const renderedParts: string[] = [];
  let partOffset = 0;

  for (let index = 0; index < deliveredParts.length; index += 1) {
    const { part, body, delivered } = deliveredParts[index]!;
    const heading = `Part ${index + 1}:`;
    const hasBody = body.trim().length > 0;
    const textShift = resolveBurstPartTextShift({
      partText: part.text,
      body,
      partOffset,
      headingLength: heading.length,
    });
    const labels = delivered.flatMap(({ attachment, references }) => {
      const shiftedAttachment =
        attachment.kind === "mention_target" && hasBody
          ? shiftMentionAttachmentRanges([attachment], textShift)[0]!
          : attachment;
      attachments.push(shiftedAttachment);
      return references.map(({ group, name }) => {
        const position = ++positions[group];
        return `${BURST_GROUP_LABELS[group]} #${position}: ${JSON.stringify(name)}`;
      });
    });
    const blocks = [hasBody ? `${heading}\n${body}` : heading];
    if (labels.length) blocks.push(labels.map((label) => `- ${label}`).join("\n"));
    const rendered = blocks.join("\n\n");
    renderedParts.push(rendered);
    partOffset += rendered.length + 2;
  }

  const text = renderedParts.join("\n\n");
  return { text, attachments, count: deliveredParts.length };
}

export function resolveComposerAttachmentSubmitFormat(input: {
  supportsForgeAttachments?: boolean;
}): ComposerAttachmentSubmitFormat {
  // COMPAT(githubAttachmentKinds): emit legacy GitHub attachments for daemons
  // predating forge-neutral attachments. Remove after 2027-01-17 once the
  // supported daemon floor is >= v0.2.0.
  return input.supportsForgeAttachments === false ? "legacy-github" : "forge";
}

export function splitComposerAttachmentsForSubmit(
  attachments: ComposerAttachment[],
  options: SplitComposerAttachmentsOptions = {},
): {
  images: ImageAttachment[];
  attachments: AgentAttachment[];
} {
  const images: ImageAttachment[] = [];
  const agentAttachments: AgentAttachment[] = [];
  // COMPAT(githubAttachmentKinds): emit legacy GitHub attachments for daemons
  // predating forge-neutral attachments. Remove after 2027-01-17 once the
  // supported daemon floor is >= v0.2.0.
  const buildSearchAttachment =
    options.format === "legacy-github"
      ? buildLegacyGitHubAttachmentFromSearchItem
      : buildForgeAttachmentFromSearchItem;

  for (const attachment of attachments) {
    if (attachment.kind === "quote") {
      continue;
    }

    if (attachment.kind === "image") {
      images.push(attachment.metadata);
      continue;
    }

    if (attachment.kind === "file") {
      agentAttachments.push(attachment.attachment);
      continue;
    }

    if (attachment.kind === "workspace_file") {
      agentAttachments.push(workspaceFileAttachmentToAgentAttachment(attachment));
      continue;
    }

    if (attachment.kind === "mention_target") {
      agentAttachments.push(mentionTargetAttachmentToAgentAttachment(attachment));
      continue;
    }

    if (attachment.kind === "plugin_resource") {
      agentAttachments.push(pluginResourceAttachmentToAgentAttachment(attachment));
      continue;
    }

    if (isWorkspaceAttachment(attachment)) {
      if (attachment.kind === "browser_element" && attachment.attachment.screenshot) {
        images.push(attachment.attachment.screenshot);
      }
      const workspaceAttachment = workspaceAttachmentToSubmitAttachment(attachment);
      if (workspaceAttachment) {
        agentAttachments.push(workspaceAttachment);
      }
      continue;
    }

    const reviewAttachment = buildSearchAttachment(attachment.item);
    if (reviewAttachment) {
      agentAttachments.push(reviewAttachment);
    }
  }

  return {
    images,
    attachments: agentAttachments,
  };
}

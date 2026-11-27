import type {
  ComposerAttachment,
  QuoteComposerAttachment,
  QuoteTopicSourceMetadata,
  UserComposerAttachment,
} from "./types";

export type { QuoteComposerAttachment, QuoteTopicSourceMetadata } from "./types";

function normalizeOptionalQuoteField(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeQuoteTopicMetadata(
  input: QuoteTopicSourceMetadata | undefined,
): QuoteTopicSourceMetadata {
  if (!input) return {};
  const topicKey = normalizeOptionalQuoteField(input.topicKey);
  const rootMessageId = normalizeOptionalQuoteField(input.rootMessageId);
  const taskId = normalizeOptionalQuoteField(input.taskId);
  const sourceMessageId = normalizeOptionalQuoteField(input.sourceMessageId);
  return {
    ...(topicKey ? { topicKey } : {}),
    ...(rootMessageId ? { rootMessageId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
  };
}

/** The identity each excerpt must establish on its own before it can route a reply. */
export interface ConfirmedQuoteTopic extends QuoteTopicSourceMetadata {
  topicKey: string;
  rootMessageId: string;
}

function readConfirmedQuoteTopic(source: QuoteTopicSourceMetadata | undefined) {
  const { topicKey, rootMessageId, taskId, sourceMessageId } = normalizeQuoteTopicMetadata(source);
  if (topicKey?.startsWith("msg:")) {
    const root = topicKey.slice(4);
    if (!root || root !== root.trim() || (rootMessageId && rootMessageId !== root)) return;
    return { topicKey, rootMessageId: root, taskId, sourceMessageId };
  }
  if (topicKey?.startsWith("task:")) {
    const task = topicKey.slice(5);
    if (!task || task !== task.trim() || !rootMessageId || (taskId && taskId !== task)) return;
    return { topicKey, rootMessageId, taskId: task, sourceMessageId };
  }
}

export function resolveSharedQuoteTopic(
  sources: Iterable<QuoteTopicSourceMetadata | undefined>,
): ConfirmedQuoteTopic | undefined {
  let shared: ConfirmedQuoteTopic | undefined;
  for (const source of sources) {
    const topic = readConfirmedQuoteTopic(source);
    if (!topic) return;
    if (!shared) {
      shared = topic;
      continue;
    }
    if (
      shared.topicKey !== topic.topicKey ||
      shared.rootMessageId !== topic.rootMessageId ||
      (shared.taskId && topic.taskId && shared.taskId !== topic.taskId)
    ) {
      return;
    }
    shared = {
      topicKey: shared.topicKey,
      rootMessageId: shared.rootMessageId,
      taskId: shared.taskId ?? topic.taskId,
      sourceMessageId:
        shared.sourceMessageId === topic.sourceMessageId ? shared.sourceMessageId : undefined,
    };
  }
  return shared;
}

export function normalizeQuoteText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => line.trim().length > 0);
  if (start === -1) return "";
  const end = lines.findLastIndex((line) => line.trim().length > 0);
  return lines.slice(start, end + 1).join("\n");
}

export function createQuoteAttachment(
  input: {
    text: string;
    id?: string;
    label?: string;
  } & QuoteTopicSourceMetadata,
): QuoteComposerAttachment {
  const label = normalizeOptionalQuoteField(input.label);
  return {
    kind: "quote",
    id: input.id ?? `quote_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    text: normalizeQuoteText(input.text),
    ...(label ? { label } : {}),
    ...normalizeQuoteTopicMetadata(input),
  };
}

export function appendQuoteAttachment(
  current: readonly UserComposerAttachment[],
  quoteText: string,
  label?: string,
  metadata?: QuoteTopicSourceMetadata,
): UserComposerAttachment[] {
  if (!normalizeQuoteText(quoteText)) return [...current];
  return [...current, createQuoteAttachment({ text: quoteText, label, ...metadata })];
}

export function formatQuoteAsMarkdownBlockquote(quoteText: string): string {
  return normalizeQuoteText(quoteText)
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

export function getNonemptyQuoteAttachments(
  attachments: readonly ComposerAttachment[],
): QuoteComposerAttachment[] {
  return attachments.filter(
    (attachment): attachment is QuoteComposerAttachment =>
      attachment.kind === "quote" && Boolean(attachment.text.trim()),
  );
}

export function hasSlashCommandWithQuotes(
  text: string,
  attachments: readonly ComposerAttachment[],
): boolean {
  // Match the providers' command token. Paths such as /usr/bin are ordinary prompts.
  return (
    /^\/[^/\s]+(?:\s|$)/.test(text.trim()) &&
    attachments.some((attachment) => attachment.kind === "quote" && attachment.text.trim())
  );
}

export function providerRequiresUnquotedSlashCommand(provider: string | null | undefined): boolean {
  return (
    provider === "claude" || provider === "codex" || provider === "opencode" || provider === "pi"
  );
}

export function composePromptTextWithQuotes(
  text: string,
  attachments: readonly ComposerAttachment[],
): string {
  const quotes = getNonemptyQuoteAttachments(attachments).map((attachment) =>
    formatQuoteAsMarkdownBlockquote(attachment.text),
  );
  if (quotes.length === 0) return text;
  const quotedBlock = quotes.join("\n\n");
  const prompt = text.trim();
  return prompt ? `${quotedBlock}\n\n${prompt}` : quotedBlock;
}

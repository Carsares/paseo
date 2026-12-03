import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import type { SubagentReportResolutionScope } from "@/agent-stream/subagent-reports/store";
import type { TopicBurstRecipient } from "@/agent-stream/topic-card/submit-topic-reply";
import type { BurstInput } from "@/composer/burst/model";

export type ImageAttachment = AttachmentMetadata;

export interface BurstTopicDelivery {
  scope: string;
  recipient: TopicBurstRecipient;
  attachmentProfile?: "topic-thread";
}

/** Undefined is ordinary delivery. Null means the topic destination is unavailable. */
export type ResolveBurstTopicDelivery = (
  input: BurstInput<ComposerAttachment>,
) => BurstTopicDelivery | null | undefined;

export interface MessagePayload {
  text: string;
  attachments: ComposerAttachment[];
  cwd: string;
  forceSend?: boolean;
  /** The caller owns a retryable submission with this message ID. */
  clientMessageId?: string;
  /**
   * Client-only report binding for the exact text of a burst whose quotes were inlined.
   * Never serialized onto the wire.
   */
  boundReportId?: string;
  /**
   * Client-only originating Main Control report scope frozen when a message was queued or
   * recalled from queue. `null` explicitly disables report resolution for legacy queue entries
   * lacking a trusted scope so destination agents never reconstruct ownership. Never serialized
   * onto the wire.
   */
  reportResolutionScope?: SubagentReportResolutionScope | null;
  /** Routing is determined from each original part, before adding headings and quote text. */
  burstTopic?: {
    delivery: BurstTopicDelivery;
    parts: BurstInput<ComposerAttachment>[];
    quotesInlined: boolean;
  };
}

/**
 * Text the draft owner hands the editor. `hydrated` is the owner's answer to a mount:
 * the draft's text as persisted or still pending from the editor that unmounted.
 */
export interface TextReplacement {
  kind: "initial" | "hydrated" | "replace";
  key: string;
  text: string;
}

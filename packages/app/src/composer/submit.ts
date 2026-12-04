import { i18n } from "@/i18n/i18next";
import { generateMessageId } from "@/types/stream";
import { create } from "zustand";
import type { ComposerAttachment } from "@/attachments/types";
import type { BurstInput } from "@/composer/burst/model";
import type { BurstTopicDelivery, ResolveBurstTopicDelivery } from "@/composer/types";

export function agentBurstScope(serverId: string, agentId: string) {
  return JSON.stringify(["agent-composer", serverId, agentId]);
}

export const useBurstSubmissionLocks = create<ReadonlySet<string>>(() => new Set());

export function beginBurstSubmission(scope: string): (() => void) | null {
  const locks = useBurstSubmissionLocks.getState();
  if (locks.has(scope)) return null;
  useBurstSubmissionLocks.setState(new Set([...locks, scope]), true);
  return () => {
    const next = new Set(useBurstSubmissionLocks.getState());
    next.delete(scope);
    useBurstSubmissionLocks.setState(next, true);
  };
}

export const useBurstSubmissionErrors = create<ReadonlyMap<string, string>>(() => new Map());

export function setBurstSubmissionError(scope: string, message?: string): void {
  useBurstSubmissionErrors.setState((errors) => {
    if (errors.get(scope) === message) return errors;
    const next = new Map(errors);
    if (message === undefined) next.delete(scope);
    else next.set(scope, message);
    return next;
  }, true);
}

const burstSubmissionIds = new Map<string, Map<string, string>>();
const burstTails = new Map<string, { revision: object | undefined; groupId: string }>();

export function burstTailGroupId(draftKey: string, revision: object | undefined): string {
  const previous = burstTails.get(draftKey);
  if (previous && previous.revision === revision) return previous.groupId;
  if (previous) finishBurstSubmission(previous.groupId);
  const groupId = generateMessageId();
  burstTails.set(draftKey, { revision, groupId });
  return groupId;
}

export function forgetBurstTail(draftKey: string, groupId?: string): void {
  const current = burstTails.get(draftKey);
  if (!current || (groupId !== undefined && current.groupId !== groupId)) return;
  burstTails.delete(draftKey);
  finishBurstSubmission(current.groupId);
}

interface ResolveBurstGroupDeliveryInput {
  parts: readonly BurstInput<ComposerAttachment>[];
  destination: string | null | undefined;
  resolve: ResolveBurstTopicDelivery | undefined;
  canWrite: (() => boolean) | undefined;
}

export function resolveBurstGroupDelivery({
  parts,
  destination,
  resolve,
  canWrite,
}: ResolveBurstGroupDeliveryInput): BurstTopicDelivery | null | undefined {
  const destinations = resolve ? parts.map(resolve) : [];
  const first = destinations[0];
  const expected = destination === undefined ? (first?.scope ?? null) : destination;
  if ((first?.scope ?? null) !== expected) return null;
  if (first && canWrite?.() === false) return null;
  if (
    destinations.some(
      (target) =>
        target === null ||
        (target?.scope ?? null) !== expected ||
        target?.attachmentProfile !== first?.attachmentProfile,
    )
  ) {
    return null;
  }
  return first;
}

export function rememberBurstSubmission(
  groupId: string,
  target: unknown,
  payload: { text: string; attachments: readonly unknown[] },
): string {
  const signature = JSON.stringify([target, payload.text, payload.attachments]);
  const intents = burstSubmissionIds.get(groupId) ?? new Map<string, string>();
  const existing = intents.get(signature);
  if (existing) return existing;
  const id = generateMessageId();
  intents.set(signature, id);
  burstSubmissionIds.set(groupId, intents);
  return id;
}

export function finishBurstSubmission(groupId: string): void {
  burstSubmissionIds.delete(groupId);
}

export type AgentInputSubmitResult = "noop" | "queued" | "submitted" | "failed";

export interface AgentInputSubmitDraftReceipt<TAttachment> {
  /**
   * Returns whether the composer draft still matches the identity and revision captured for this
   * submission. Returning `false` protects concurrent edits or background draft migrations from
   * being cleared by a delayed success receipt.
   */
  isUnchanged: () => boolean;
  /**
   * Restores a failed clear-on-submit payload while respecting whether the draft changed during
   * the in-flight send (for example, merging with recovered content instead of overwriting it).
   */
  restoreFailedDraft?: (input: {
    message: string;
    attachments: TAttachment[];
    unchanged: boolean;
  }) => void;
}

export interface AgentInputSubmitActionInput<TAttachment> {
  message: string;
  attachments: TAttachment[];
  hasExternalContent?: boolean;
  allowEmptySubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  forceSend?: boolean;
  isAgentRunning: boolean;
  canSubmit: boolean;
  queueMessage: (input: { message: string; attachments: TAttachment[] }) => void | boolean;
  submitMessage: (input: { message: string; attachments: TAttachment[] }) => Promise<void>;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  setUserInput: (text: string) => void;
  setAttachments: (attachments: TAttachment[]) => void;
  setSendError: (message: string | null) => void;
  setIsProcessing: (isProcessing: boolean) => void;
  captureDraftReceipt?: () => AgentInputSubmitDraftReceipt<TAttachment>;
  onSubmitError?: (error: unknown) => void;
  failedToSendMessage?: string;
}

function restoreFailedSubmittedDraft<TAttachment>(input: {
  draftReceipt: AgentInputSubmitDraftReceipt<TAttachment> | undefined;
  message: string;
  attachments: TAttachment[];
  setUserInput: (text: string) => void;
  setAttachments: (attachments: TAttachment[]) => void;
}): void {
  const { draftReceipt, message, attachments, setUserInput, setAttachments } = input;
  if (draftReceipt?.restoreFailedDraft) {
    draftReceipt.restoreFailedDraft({
      message,
      attachments,
      unchanged: draftReceipt.isUnchanged(),
    });
    return;
  }
  setUserInput(message);
  setAttachments(attachments);
}

export async function submitAgentInput<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
): Promise<AgentInputSubmitResult> {
  const trimmedMessage = input.message.trim();
  const attachments = input.attachments;
  const shouldClearOnSubmit = input.submitBehavior !== "preserve-and-lock";

  if (
    !trimmedMessage &&
    attachments.length === 0 &&
    !input.hasExternalContent &&
    !input.allowEmptySubmit
  ) {
    return "noop";
  }

  if (!input.canSubmit) {
    return "noop";
  }

  if (input.isAgentRunning && !input.forceSend) {
    if (input.queueMessage({ message: trimmedMessage, attachments }) === false) return "noop";
    if (shouldClearOnSubmit) {
      input.setUserInput("");
      input.setAttachments([]);
    }
    return "queued";
  }

  // Clear immediately so the submitted timeline row and composer state stay in sync.
  if (shouldClearOnSubmit) {
    input.setUserInput("");
    input.setAttachments([]);
  }
  const draftReceipt = input.captureDraftReceipt?.();
  input.setSendError(null);
  input.setIsProcessing(true);

  try {
    await input.submitMessage({ message: trimmedMessage, attachments });
    if (!draftReceipt || draftReceipt.isUnchanged()) {
      input.clearDraft("sent");
    }
    input.setIsProcessing(false);
    return "submitted";
  } catch (error) {
    input.onSubmitError?.(error);
    if (shouldClearOnSubmit) {
      restoreFailedSubmittedDraft({
        draftReceipt,
        message: trimmedMessage,
        attachments,
        setUserInput: input.setUserInput,
        setAttachments: input.setAttachments,
      });
    }
    input.setSendError(
      error instanceof Error
        ? error.message
        : (input.failedToSendMessage ?? i18n.t("composer.errors.failedToSend")),
    );
    input.setIsProcessing(false);
    return "failed";
  }
}

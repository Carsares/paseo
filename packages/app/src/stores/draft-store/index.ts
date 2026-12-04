import { buildTopicReplyDraftKey, useTopicStreamViewStore } from "@/stores/topic-stream-view-store";
import { TopicReplyRouteModeSchema } from "@getpaseo/protocol/messages";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type {
  AttachmentMetadata,
  UserComposerAttachment,
  WorkspaceFileComposerAttachment,
} from "@/attachments/types";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { appendWorkspaceFileAttachment } from "@/attachments/workspace-file";
import {
  garbageCollectAttachments,
  persistAttachmentFromDataUrl,
  persistAttachmentFromFileUri,
} from "@/attachments/service";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useSessionStore, type SessionState } from "@/stores/session-store";
import { useWorkspaceAttachmentsStore } from "@/attachments/workspace-attachments-store";
import {
  applyClearDraftRecord,
  editDraftRecordText,
  collectReferencedAttachmentIdsFromState,
  DRAFT_STORE_VERSION,
  isAttachmentMetadata,
  isCanonicalDraftInput,
  isLegacyDraftImage,
  normalizeComposerAttachment,
  pruneFinalizedDraftRecords,
  toDraftInputIfReady,
  type DraftInput,
  type DraftLifecycleState,
  type DraftRecord,
  type DraftStoreState,
} from "./state";
import { migrateDraftInput, migratePersistedState, type MigrateLegacyImages } from "./migration";
import { createDraftPersistStorage } from "./persistence";
import { createQuoteAwareDraftStorage } from "./quote-persistence";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { applyMetadataPatch } from "@/composer/draft/metadata";
import { hasDraftContent } from "@/composer/draft/input-draft-core";

export type { DraftInput, DraftLifecycleState } from "./state";

interface DraftStoreActions {
  getDraftInput: (draftKey: string) => DraftInput | undefined;
  hydrateDraftInput: (input: { draftKey: string }) => Promise<DraftInput | undefined>;
  saveDraftInput: (input: { draftKey: string; draft: DraftInput }) => void;
  saveDraftInputIfAbsent: (input: { draftKey: string; draft: DraftInput }) => void;
  /** Applies a pure update, which may be replayed once after restoring disk state. An emptied input abandons the draft. */
  updateDraftInput: (input: {
    draftKey: string;
    update: (current: DraftInput) => DraftInput;
  }) => void;
  editDraftText: (input: { draftKey: string; text: string }) => void;
  /**
   * Sets the text on behalf of something other than the input, which then shows it. Use
   * `editDraftText` for the input's own edits.
   */
  replaceDraftText: (input: { draftKey: string; text: string }) => void;
  markDraftLifecycle: (input: { draftKey: string; lifecycle: DraftLifecycleState }) => void;
  clearDraftInput: (input: {
    draftKey: string;
    lifecycle?: Exclude<DraftLifecycleState, "active">;
  }) => void;
  /** Plugin metadata the draft will create its agent with; see `composer/draft/metadata`. */
  patchDraftMetadata: (input: { draftKey: string; patch: Record<string, JsonValue> }) => void;
  clearDraftMetadata: (input: { draftKey: string }) => void;
  attachWorkspaceFile: (input: {
    draftKey: string;
    attachment: WorkspaceFileComposerAttachment;
  }) => Promise<void>;
  getCreateModalDraft: () => DraftInput | null;
  saveCreateModalDraft: (draft: DraftInput | null) => void;
  collectActiveAttachmentIds: () => string[];
}

interface DraftStoreRuntimeState {
  attachmentFocusRequestByDraftKey: Record<string, number>;
  /** Counts `replaceDraftText`, so a mounted input knows to show text it did not type. */
  textReplacementRequestByDraftKey: Record<string, number>;
  /**
   * Kept beside the prompt so a composer that remounts finds it. Not persisted, and not cleared
   * with an emptied prompt: a plugin's choice outlives the text until the draft is sent.
   */
  metadataByDraftKey: Record<string, Record<string, JsonValue>>;
}

type DraftStore = DraftStoreState & DraftStoreRuntimeState & DraftStoreActions;

let gcScheduled = false;
const draftPersistStorage = createDraftPersistStorage(createQuoteAwareDraftStorage(AsyncStorage));

export function flushDraftPersistStorage(): Promise<void> {
  return draftPersistStorage?.flush() ?? Promise.resolve();
}

type DraftIntent = (record: DraftRecord | undefined) => DraftRecord | undefined;

function beginDraftHydration() {
  let finish = () => {};
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    done,
    finish,
    resumeWrites: draftPersistStorage.pauseWrites(),
    intents: new Map<string, DraftIntent[]>(),
    modalChanged: false,
  };
}

let hydration: ReturnType<typeof beginDraftHydration> | undefined;

function applyDraftIntent(
  set: (update: (state: DraftStore) => Partial<DraftStore>) => void,
  draftKey: string,
  intent: DraftIntent,
): void {
  set((state) => {
    const previous = state.drafts[draftKey];
    const next = intent(previous);
    if (hydration) {
      const intents = hydration.intents.get(draftKey) ?? [];
      intents.push(intent);
      hydration.intents.set(draftKey, intents);
    }
    if (next === previous) return state;
    const drafts = { ...state.drafts };
    if (next) drafts[draftKey] = next;
    else delete drafts[draftKey];
    return { drafts };
  });
}

function createDraftRecord(input: {
  draft: DraftInput;
  lifecycle: DraftLifecycleState;
  previousVersion?: number;
}): DraftRecord {
  return {
    input: {
      text: input.draft.text,
      attachments: input.draft.attachments.map(normalizeComposerAttachment),
    },
    lifecycle: input.lifecycle,
    updatedAt: Date.now(),
    version: (input.previousVersion ?? 0) + 1,
  };
}

const migrateLegacyImages: MigrateLegacyImages = async (images) => {
  if (images.length === 0) {
    return [];
  }

  const migrated = await Promise.all(
    images.map(async (entry) => {
      if (isAttachmentMetadata(entry)) {
        return entry;
      }
      if (!isLegacyDraftImage(entry)) {
        return null;
      }

      try {
        if (entry.uri.startsWith("data:")) {
          return await persistAttachmentFromDataUrl({
            dataUrl: entry.uri,
            mimeType: entry.mimeType,
          });
        }

        return await persistAttachmentFromFileUri({
          uri: entry.uri,
          mimeType: entry.mimeType,
        });
      } catch (error) {
        console.warn("[DraftStore] Failed to migrate legacy draft attachment", {
          uri: entry.uri,
          error,
        });
        return null;
      }
    }),
  );

  return migrated.filter((entry): entry is AttachmentMetadata => entry !== null);
};

async function runAttachmentGc(): Promise<void> {
  // Restored drafts and workspace attachments can both reference screenshot files.
  await hydration?.done;
  await useWorkspaceAttachmentsStore.hydration;
  gcScheduled = false;
  const nowMs = Date.now();

  useDraftStore.setState((state) => {
    const prunedDrafts = pruneFinalizedDraftRecords({ drafts: state.drafts, nowMs });
    if (prunedDrafts === state.drafts) {
      return state;
    }
    return {
      ...state,
      drafts: prunedDrafts,
    };
  });

  const referencedIds = new Set<string>();
  for (const id of useDraftStore.getState().collectActiveAttachmentIds()) {
    referencedIds.add(id);
  }
  for (const draft of Object.values(useTopicStreamViewStore.getState().inlineReplyDrafts)) {
    for (const attachment of draft.attachments) {
      if (attachment.kind === "image") referencedIds.add(attachment.metadata.id);
    }
  }
  for (const id of collectRetainedAttachmentIds()) {
    referencedIds.add(id);
  }

  const pendingByDraftId = useCreateFlowStore.getState().pendingByDraftId;
  for (const pendingCreate of Object.values(pendingByDraftId)) {
    if (pendingCreate.lifecycle !== "active" || !pendingCreate.images) {
      continue;
    }
    for (const image of pendingCreate.images) {
      referencedIds.add(image.id);
    }
  }

  const sessions = useSessionStore.getState().sessions;
  for (const session of Object.values(sessions)) {
    collectQueuedMessageAttachmentIds(session, referencedIds);
    collectStreamUserImageIds(session.agentStreamTail, referencedIds);
    collectStreamUserImageIds(session.agentStreamHead, referencedIds);
  }

  // Browser-element screenshots live in the workspace attachment store, not in
  // drafts, so collect their ids here to keep them from being garbage collected
  // before the user sends the message.
  const attachmentsByScope = useWorkspaceAttachmentsStore.getState().attachmentsByScope;
  for (const attachments of Object.values(attachmentsByScope)) {
    for (const attachment of attachments) {
      if (attachment.kind === "browser_element" && attachment.attachment.screenshot) {
        referencedIds.add(attachment.attachment.screenshot.id);
      }
    }
  }

  try {
    await garbageCollectAttachments({ referencedIds });
  } catch (error) {
    console.warn("[DraftStore] Attachment garbage collection failed", error);
  }
}

function collectQueuedMessageAttachmentIds(
  session: SessionState,
  referencedIds: Set<string>,
): void {
  for (const queue of session.queuedMessages.values()) {
    for (const queuedMessage of queue) {
      for (const attachment of queuedMessage.attachments) {
        if (attachment.kind === "image") {
          referencedIds.add(attachment.metadata.id);
        } else if (attachment.kind === "browser_element" && attachment.attachment.screenshot) {
          referencedIds.add(attachment.attachment.screenshot.id);
        }
      }
    }
  }
}

function collectStreamUserImageIds(
  streams: SessionState["agentStreamTail"],
  referencedIds: Set<string>,
): void {
  for (const stream of streams.values()) {
    for (const item of stream) {
      if (item.kind !== "user_message") continue;
      for (const image of item.images ?? []) {
        referencedIds.add(image.id);
      }
    }
  }
}

function scheduleAttachmentGc(): void {
  if (gcScheduled) {
    return;
  }
  gcScheduled = true;
  if (typeof queueMicrotask === "function") {
    queueMicrotask(() => {
      void runAttachmentGc();
    });
    return;
  }
  setTimeout(() => {
    void runAttachmentGc();
  }, 0);
}

async function migrateAllLegacyDrafts(): Promise<void> {
  const state = useDraftStore.getState();
  const keys = Object.entries(state.drafts)
    .filter(([, record]) => record.lifecycle === "active" && !isCanonicalDraftInput(record.input))
    .map(([draftKey]) => draftKey);

  for (const draftKey of keys) {
    try {
      await state.hydrateDraftInput({ draftKey });
    } catch (error) {
      console.warn("[DraftStore] Failed to migrate draft during startup", {
        draftKey,
        error,
      });
    }
  }
}

export const useDraftStore = create<DraftStore>()(
  persist(
    (set, get) => ({
      drafts: {},
      createModalDraft: null,
      attachmentFocusRequestByDraftKey: {},
      textReplacementRequestByDraftKey: {},
      metadataByDraftKey: {},

      getDraftInput: (draftKey) => {
        const record = get().drafts[draftKey];
        return toDraftInputIfReady(record);
      },

      hydrateDraftInput: async ({ draftKey }) => {
        if (hydration) await hydration.done;
        const current = get().drafts[draftKey];
        if (!current) {
          return undefined;
        }
        if (current.lifecycle !== "active") {
          return undefined;
        }
        const ready = toDraftInputIfReady(current);
        if (ready) {
          return ready;
        }

        const migratedDraft = await migrateDraftInput(
          { rawInput: current.input },
          { migrateLegacyImages },
        );

        set((state) => {
          const existing = state.drafts[draftKey];
          if (existing !== current) {
            return state;
          }
          return {
            drafts: {
              ...state.drafts,
              [draftKey]: createDraftRecord({
                draft: migratedDraft,
                lifecycle: existing.lifecycle,
                previousVersion: existing.version,
              }),
            },
          };
        });

        scheduleAttachmentGc();
        return get().getDraftInput(draftKey);
      },

      saveDraftInput: ({ draftKey, draft }) => {
        applyDraftIntent(set, draftKey, (existing) =>
          createDraftRecord({ draft, lifecycle: "active", previousVersion: existing?.version }),
        );
        scheduleAttachmentGc();
      },

      saveDraftInputIfAbsent: ({ draftKey, draft }) => {
        applyDraftIntent(
          set,
          draftKey,
          (existing) => existing ?? createDraftRecord({ draft, lifecycle: "active" }),
        );
        scheduleAttachmentGc();
      },

      updateDraftInput: ({ draftKey, update }) => {
        applyDraftIntent(set, draftKey, (existing) => {
          const next = update(toDraftInputIfReady(existing) ?? { text: "", attachments: [] });
          if (hasDraftContent(next)) {
            return createDraftRecord({
              draft: next,
              lifecycle: "active",
              previousVersion: existing?.version,
            });
          }
          return existing
            ? (applyClearDraftRecord({
                record: existing,
                lifecycle: "abandoned",
                nowMs: Date.now(),
              }) ?? undefined)
            : undefined;
        });
        scheduleAttachmentGc();
      },

      editDraftText: ({ draftKey, text }) => {
        applyDraftIntent(set, draftKey, (existing) =>
          editDraftRecordText(existing, text, Date.now()),
        );
      },

      replaceDraftText: ({ draftKey, text }) => {
        pendingRecoveryReplacementsByDraftKey.delete(draftKey);
        get().editDraftText({ draftKey, text });
        set((state) => ({
          textReplacementRequestByDraftKey: {
            ...state.textReplacementRequestByDraftKey,
            [draftKey]: (state.textReplacementRequestByDraftKey[draftKey] ?? 0) + 1,
          },
        }));
      },

      markDraftLifecycle: ({ draftKey, lifecycle }) => {
        applyDraftIntent(set, draftKey, (existing) => {
          if (!existing || existing.lifecycle === lifecycle) return existing;
          return { ...existing, lifecycle, updatedAt: Date.now(), version: existing.version + 1 };
        });
        scheduleAttachmentGc();
      },

      clearDraftInput: ({ draftKey, lifecycle }) => {
        applyDraftIntent(set, draftKey, (existing) =>
          existing
            ? (applyClearDraftRecord({ record: existing, lifecycle, nowMs: Date.now() }) ??
              undefined)
            : undefined,
        );
        scheduleAttachmentGc();
      },

      patchDraftMetadata: ({ draftKey, patch }) => {
        set((state) => {
          const next = applyMetadataPatch(state.metadataByDraftKey[draftKey] ?? {}, patch);
          const { [draftKey]: _previous, ...others } = state.metadataByDraftKey;
          return {
            metadataByDraftKey:
              Object.keys(next).length > 0 ? { ...others, [draftKey]: next } : others,
          };
        });
      },

      clearDraftMetadata: ({ draftKey }) => {
        set((state) => {
          if (!(draftKey in state.metadataByDraftKey)) return state;
          const { [draftKey]: _removed, ...others } = state.metadataByDraftKey;
          return { metadataByDraftKey: others };
        });
      },

      attachWorkspaceFile: async ({ draftKey, attachment }) => {
        await get().hydrateDraftInput({ draftKey });
        set((state) => {
          const existing = state.drafts[draftKey];
          const draft = toDraftInputIfReady(existing) ?? { text: "", attachments: [] };
          return {
            drafts: {
              ...state.drafts,
              [draftKey]: createDraftRecord({
                draft: {
                  ...draft,
                  attachments: appendWorkspaceFileAttachment(draft.attachments, attachment),
                },
                lifecycle: "active",
                previousVersion: existing?.version,
              }),
            },
            attachmentFocusRequestByDraftKey: {
              ...state.attachmentFocusRequestByDraftKey,
              [draftKey]: (state.attachmentFocusRequestByDraftKey[draftKey] ?? 0) + 1,
            },
          };
        });
        scheduleAttachmentGc();
      },

      getCreateModalDraft: () => {
        const record = get().createModalDraft;
        return toDraftInputIfReady(record) ?? null;
      },

      saveCreateModalDraft: (draft) => {
        if (hydration) hydration.modalChanged = true;
        set((state) => {
          if (!draft) {
            return { createModalDraft: null };
          }
          return {
            createModalDraft: createDraftRecord({
              draft,
              lifecycle: "active",
              previousVersion: state.createModalDraft?.version,
            }),
          };
        });
        scheduleAttachmentGc();
      },

      collectActiveAttachmentIds: () => {
        return Array.from(collectReferencedAttachmentIdsFromState(get()).values());
      },
    }),
    {
      name: "paseo-drafts",
      version: DRAFT_STORE_VERSION,
      storage: draftPersistStorage,
      partialize: ({ drafts, createModalDraft }) => ({ drafts, createModalDraft }),
      migrate: (state) =>
        migratePersistedState(state, {
          migrateLegacyImages,
          nowMs: Date.now(),
        }),
      merge: (persisted, current) => {
        const restored = persisted as Partial<DraftStoreState> | undefined;
        const drafts = { ...current.drafts, ...restored?.drafts };
        for (const [draftKey, intents] of hydration?.intents ?? []) {
          const record = intents.reduce(
            (previous, intent) => intent(previous),
            restored?.drafts?.[draftKey],
          );
          if (record) drafts[draftKey] = record;
          else delete drafts[draftKey];
        }
        // Metadata is runtime-only. Keep the already applied patches and clears in current.
        return {
          ...current,
          drafts,
          createModalDraft: hydration?.modalChanged
            ? current.createModalDraft
            : (restored?.createModalDraft ?? null),
        };
      },
      onRehydrateStorage: () => {
        const window = (hydration ??= beginDraftHydration());
        return (_state, error) => {
          hydration = undefined;
          if (!error && draftPersistStorage.hasPendingWrite()) {
            // Replace the pending partial checkpoint with the complete merged state.
            useDraftStore.setState((state) => state);
          }
          window.resumeWrites(Boolean(error));
          window.finish();
          void migrateAllLegacyDrafts();
          scheduleAttachmentGc();
        };
      },
    },
  ),
);

const recoveryTargetSchema = z.strictObject({
  recoveryId: z.string(),
  topicKey: z.string(),
  taskId: z.string().optional(),
  rootMessageId: z.string().optional(),
  promptPreview: z.string(),
  routeMode: TopicReplyRouteModeSchema,
  decisionContext: z.strictObject({
    kind: z.literal("task_blocking_question"),
    taskId: z.string().optional(),
    question: z.string(),
    blockingQuestionGeneration: z.string().optional(),
    staleNotice: z.string().optional(),
  }),
});

export type RecoveredTopicReplyTarget = z.infer<typeof recoveryTargetSchema>;
const recoveryStateSchema = z.strictObject({
  byScope: z.record(z.string(), z.array(recoveryTargetSchema)),
});

export function buildDecisionRecoveryScope(serverId: string, workspaceId: string, agentId: string) {
  return JSON.stringify([serverId, workspaceId, agentId]);
}

export const useDecisionRecoveryStore = create<
  z.infer<typeof recoveryStateSchema> & {
    add: (scope: string, target: RecoveredTopicReplyTarget) => void;
    remove: (scope: string, recoveryId: string) => void;
  }
>()(
  persist(
    (set) => ({
      byScope: {},
      add: (scope, target) =>
        set((state) => {
          const targets = state.byScope[scope] ?? [];
          if (targets.some((entry) => entry.recoveryId === target.recoveryId)) return state;
          return { byScope: { ...state.byScope, [scope]: [...targets, target] } };
        }),
      remove: (scope, recoveryId) =>
        set((state) => {
          const byScope = { ...state.byScope };
          const remaining = byScope[scope]?.filter((entry) => entry.recoveryId !== recoveryId);
          if (remaining?.length) byScope[scope] = remaining;
          else delete byScope[scope];
          return { byScope };
        }),
    }),
    {
      name: "paseo-topic-decision-recovery",
      skipHydration: true,
      storage: createValidatedPersistStorage(AsyncStorage, recoveryStateSchema),
      partialize: ({ byScope }) => ({ byScope }),
    },
  ),
);

export const decisionRecoveryHydrated = useDecisionRecoveryStore.persist.rehydrate();

export function buildLegacyDecisionRecoveryDraftKey(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  target: Pick<RecoveredTopicReplyTarget, "topicKey" | "recoveryId">;
}): string {
  const baseKey = buildTopicReplyDraftKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    topicKey: input.target.topicKey,
    decision: true,
  });
  return `${baseKey}:recovery:${input.target.recoveryId}`;
}

function serializeDraftAttachment(attachment: UserComposerAttachment): string {
  return JSON.stringify(normalizeComposerAttachment(attachment));
}

export function mergeRecoveredDraftText(existingText: string, incomingText: string): string {
  if (!incomingText.trim()) return existingText;
  if (!existingText.trim()) return incomingText;
  if (existingText === incomingText || existingText.endsWith(`\n\n${incomingText}`)) {
    return existingText;
  }
  return `${existingText}\n\n${incomingText}`;
}

export function mergeRecoveredDraftInput(
  existing: DraftInput | undefined,
  incoming: DraftInput,
): DraftInput {
  const normalizedExisting: DraftInput = existing
    ? {
        text: existing.text,
        attachments: existing.attachments.map(normalizeComposerAttachment),
      }
    : { text: "", attachments: [] };
  const normalizedIncoming: DraftInput = {
    text: incoming.text,
    attachments: incoming.attachments.map(normalizeComposerAttachment),
  };
  const text = mergeRecoveredDraftText(normalizedExisting.text, normalizedIncoming.text);
  const attachments = [...normalizedExisting.attachments];
  const seen = new Set(attachments.map(serializeDraftAttachment));
  for (const attachment of normalizedIncoming.attachments) {
    const key = serializeDraftAttachment(attachment);
    if (seen.has(key)) continue;
    seen.add(key);
    attachments.push(attachment);
  }
  return { text, attachments };
}

function areAttachmentListsEqual(
  left: readonly UserComposerAttachment[],
  right: readonly UserComposerAttachment[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (serializeDraftAttachment(left[index]!) !== serializeDraftAttachment(right[index]!)) {
      return false;
    }
  }
  return true;
}

function areDraftInputsEqual(left: DraftInput | undefined, right: DraftInput): boolean {
  if (!left) return false;
  if (left.text !== right.text) return false;
  return areAttachmentListsEqual(left.attachments, right.attachments);
}

export interface LiveDraftTextBridge {
  peekPendingText: () => string | null;
  flushPendingText: () => void;
}

const liveDraftTextBridgesByKey = new Map<string, Set<LiveDraftTextBridge>>();

/**
 * Registers a mounted composer input's pending after-paint text publication so async draft
 * migrations can flush and reconcile live Web edits without losing unpublished keystrokes.
 */
export function registerLiveDraftTextBridge(
  draftKey: string,
  bridge: LiveDraftTextBridge,
): () => void {
  let bridges = liveDraftTextBridgesByKey.get(draftKey);
  if (!bridges) {
    bridges = new Set();
    liveDraftTextBridgesByKey.set(draftKey, bridges);
  }
  bridges.add(bridge);
  return () => {
    const current = liveDraftTextBridgesByKey.get(draftKey);
    if (!current) return;
    current.delete(bridge);
    if (current.size === 0) {
      liveDraftTextBridgesByKey.delete(draftKey);
    }
  };
}

function peekLiveDraftPendingText(draftKey: string): string | null {
  const bridges = liveDraftTextBridgesByKey.get(draftKey);
  if (!bridges) return null;
  for (const bridge of bridges) {
    const pending = bridge.peekPendingText();
    if (pending !== null) return pending;
  }
  return null;
}

function flushLiveDraftTextBridges(draftKey: string): boolean {
  const bridges = liveDraftTextBridgesByKey.get(draftKey);
  if (!bridges) return false;
  let flushed = false;
  for (const bridge of bridges) {
    if (bridge.peekPendingText() !== null) {
      bridge.flushPendingText();
      flushed = true;
    }
  }
  return flushed;
}

const MAX_PENDING_RECOVERY_REPLACEMENTS = 16;

const pendingRecoveryReplacementsByDraftKey = new Map<
  string,
  Array<{ request: number; incoming: DraftInput }>
>();

/**
 * Returns verified recovery drafts committed at replacement revisions strictly after
 * `deliveredRequest` and up to `upToRequest`, in commit order.
 */
export function getPendingRecoveryReplacementsAfter(
  draftKey: string,
  deliveredRequest: number,
  upToRequest: number,
): DraftInput[] {
  if (upToRequest <= deliveredRequest) return [];
  const entries = pendingRecoveryReplacementsByDraftKey.get(draftKey);
  if (!entries || entries.length === 0) return [];
  return entries
    .filter((entry) => entry.request > deliveredRequest && entry.request <= upToRequest)
    .map((entry) => entry.incoming);
}

const MAX_MIGRATION_RECONCILE_ATTEMPTS = 6;

async function isAlreadyDurableWithoutConcurrentEdits(input: {
  targetDraftKey: string;
  initialRecord: DraftRecord | undefined;
  initialDraft: DraftInput | undefined;
  initialMerged: DraftInput;
}): Promise<boolean> {
  const { targetDraftKey, initialRecord, initialDraft, initialMerged } = input;
  if (!initialDraft || !areDraftInputsEqual(initialDraft, initialMerged)) return false;
  try {
    await flushDraftPersistStorage();
    const durable = await readDurableDraftInput(targetDraftKey);
    return (
      peekLiveDraftPendingText(targetDraftKey) === null &&
      useDraftStore.getState().drafts[targetDraftKey] === initialRecord &&
      areDraftInputsEqual(durable, initialMerged)
    );
  } catch {
    return false;
  }
}

function matchesDurableSnapshot(
  durable: DraftInput | undefined,
  expected: DraftInput | undefined,
): boolean {
  if (expected === undefined) return durable === undefined;
  return areDraftInputsEqual(durable, expected);
}

async function persistAndVerifyMigrationCandidate(input: {
  targetDraftKey: string;
  merged: DraftInput;
  candidateRecord: DraftRecord;
  stateBeforeWrite: Pick<DraftStoreState, "drafts" | "createModalDraft">;
}): Promise<"verified" | "retry" | "failed"> {
  const { targetDraftKey, merged, candidateRecord, stateBeforeWrite } = input;
  let durable: DraftInput | undefined;
  try {
    draftPersistStorage.setItem("paseo-drafts", {
      state: {
        drafts: {
          ...stateBeforeWrite.drafts,
          [targetDraftKey]: candidateRecord,
        },
        createModalDraft: stateBeforeWrite.createModalDraft,
      },
      version: DRAFT_STORE_VERSION,
    });
    await flushDraftPersistStorage();
    durable = await readDurableDraftInput(targetDraftKey);
  } catch {
    return "failed";
  }
  const currentState = useDraftStore.getState();
  const storeChanged =
    currentState.drafts !== stateBeforeWrite.drafts ||
    currentState.createModalDraft !== stateBeforeWrite.createModalDraft;
  const livePending = peekLiveDraftPendingText(targetDraftKey) !== null;
  if (!storeChanged && !livePending) {
    return areDraftInputsEqual(durable, merged) ? "verified" : "failed";
  }
  if (!storeChanged && !areDraftInputsEqual(durable, merged)) {
    return "failed";
  }
  const currentDraft = toDraftInputIfReady(currentState.drafts[targetDraftKey]);
  if (
    !draftPersistStorage.hasPendingWrite() &&
    !areDraftInputsEqual(durable, merged) &&
    !matchesDurableSnapshot(durable, currentDraft)
  ) {
    return "failed";
  }
  return "retry";
}

async function restoreDurableDraftCheckpoint(): Promise<void> {
  const latest = useDraftStore.getState();
  draftPersistStorage.setItem("paseo-drafts", {
    state: {
      drafts: latest.drafts,
      createModalDraft: latest.createModalDraft,
    },
    version: DRAFT_STORE_VERSION,
  });
  try {
    await flushDraftPersistStorage();
  } catch {
    // Best-effort checkpoint restore; backing storage is already failing.
  }
}

function commitVerifiedMigration(input: {
  targetDraftKey: string;
  candidateRecord: DraftRecord;
  finalMerged: DraftInput;
  lastObservedBaseText: string;
  normalizedIncoming: DraftInput;
  notifyComposer: boolean;
}): void {
  const {
    targetDraftKey,
    candidateRecord,
    finalMerged,
    lastObservedBaseText,
    normalizedIncoming,
    notifyComposer,
  } = input;
  useDraftStore.setState((state) => {
    const drafts = { ...state.drafts, [targetDraftKey]: candidateRecord };
    if (!notifyComposer || finalMerged.text === lastObservedBaseText) {
      return { drafts };
    }
    const nextRequest = (state.textReplacementRequestByDraftKey[targetDraftKey] ?? 0) + 1;
    const existingEntries = pendingRecoveryReplacementsByDraftKey.get(targetDraftKey) ?? [];
    const nextEntries = [
      ...existingEntries.filter((entry) => entry.request < nextRequest),
      { request: nextRequest, incoming: normalizedIncoming },
    ].slice(-MAX_PENDING_RECOVERY_REPLACEMENTS);
    pendingRecoveryReplacementsByDraftKey.set(targetDraftKey, nextEntries);
    return {
      drafts,
      textReplacementRequestByDraftKey: {
        ...state.textReplacementRequestByDraftKey,
        [targetDraftKey]: nextRequest,
      },
    };
  });
  scheduleAttachmentGc();
}

async function readDurableDraftInput(draftKey: string): Promise<DraftInput | undefined> {
  const persisted = await draftPersistStorage?.getItem("paseo-drafts");
  const record = persisted?.state?.drafts?.[draftKey];
  if (!record || !("input" in record)) return undefined;
  return toDraftInputIfReady(record as DraftRecord);
}

let draftMigrationChain: Promise<unknown> = Promise.resolve();

function serializeDraftMigration<T>(task: () => Promise<T>): Promise<T> {
  const next = draftMigrationChain.then(task, task);
  draftMigrationChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export interface MigrateDraftToOrdinaryComposerResult {
  ok: boolean;
  draft?: DraftInput;
}

/**
 * Merges recovered draft content into the ordinary composer draft key while preserving any
 * existing non-empty draft (including unpublished Web after-paint text). Persists the merged
 * candidate and verifies durable readback of BOTH text and attachments BEFORE mutating live
 * `useDraftStore` state, so unconfirmed migration text/attachments are never exposed during
 * async flush/readback or leaked into concurrent user edits on failure.
 */
export function migrateDraftToOrdinaryComposer(input: {
  targetDraftKey: string;
  incoming: DraftInput;
  notifyComposer?: boolean;
}): Promise<MigrateDraftToOrdinaryComposerResult> {
  const { targetDraftKey, incoming, notifyComposer = true } = input;
  return serializeDraftMigration(async () => {
    const normalizedIncoming: DraftInput = {
      text: incoming.text,
      attachments: incoming.attachments.map(normalizeComposerAttachment),
    };
    if (!hasDraftContent(normalizedIncoming)) {
      return { ok: true, draft: normalizedIncoming };
    }
    if (hydration) await hydration.done;
    const store = useDraftStore.getState();
    await store.hydrateDraftInput({ draftKey: targetDraftKey });
    flushLiveDraftTextBridges(targetDraftKey);

    const initialRecord = useDraftStore.getState().drafts[targetDraftKey];
    const initialDraft = toDraftInputIfReady(initialRecord);
    const initialMerged = mergeRecoveredDraftInput(initialDraft, normalizedIncoming);

    if (
      await isAlreadyDurableWithoutConcurrentEdits({
        targetDraftKey,
        initialRecord,
        initialDraft,
        initialMerged,
      })
    ) {
      return { ok: true, draft: initialMerged };
    }

    let lastCandidateVersion = initialRecord?.version ?? 0;
    let lastObservedBaseText = initialDraft?.text ?? "";
    let verifiedCandidate: { record: DraftRecord; draft: DraftInput } | undefined;

    for (let attempt = 0; attempt < MAX_MIGRATION_RECONCILE_ATTEMPTS; attempt += 1) {
      flushLiveDraftTextBridges(targetDraftKey);
      const stateBeforeWrite = useDraftStore.getState();
      const preWriteRecord = stateBeforeWrite.drafts[targetDraftKey];
      const preWriteDraft = toDraftInputIfReady(preWriteRecord);
      lastObservedBaseText = preWriteDraft?.text ?? "";

      const merged = mergeRecoveredDraftInput(preWriteDraft, normalizedIncoming);
      const candidateRecord = createDraftRecord({
        draft: merged,
        lifecycle: "active",
        previousVersion: Math.max(preWriteRecord?.version ?? 0, lastCandidateVersion),
      });
      lastCandidateVersion = candidateRecord.version;

      const outcome = await persistAndVerifyMigrationCandidate({
        targetDraftKey,
        merged,
        candidateRecord,
        stateBeforeWrite,
      });
      if (outcome === "verified") {
        verifiedCandidate = { record: candidateRecord, draft: merged };
        break;
      }
      if (outcome === "failed") break;
    }

    if (!verifiedCandidate) {
      await restoreDurableDraftCheckpoint();
      return { ok: false };
    }

    commitVerifiedMigration({
      targetDraftKey,
      candidateRecord: verifiedCandidate.record,
      finalMerged: verifiedCandidate.draft,
      lastObservedBaseText,
      normalizedIncoming,
      notifyComposer,
    });
    return { ok: true, draft: verifiedCandidate.draft };
  });
}

export interface RecoverPersistedDecisionDraftsResult {
  recoveredCount: number;
  remainingCount: number;
  failed: boolean;
}

/**
 * Recovers legacy persisted blocking-question recovery records for `(serverId, workspaceId, agentId)`
 * into the agent's ordinary composer draft, preserving any existing non-empty draft. Only removes
 * a legacy recovery record and clears its legacy draft key AFTER durable readback of the merged
 * text and attachments succeeds.
 */
export async function recoverPersistedDecisionDraftsForComposer(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
}): Promise<RecoverPersistedDecisionDraftsResult> {
  const { serverId, workspaceId, agentId } = input;
  if (!serverId || !workspaceId || !agentId) {
    return { recoveredCount: 0, remainingCount: 0, failed: false };
  }
  await decisionRecoveryHydrated;
  if (hydration) await hydration.done;
  const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
  const records = useDecisionRecoveryStore.getState().byScope[scope] ?? [];
  if (records.length === 0) {
    return { recoveredCount: 0, remainingCount: 0, failed: false };
  }
  const targetDraftKey = buildDraftStoreKey({ serverId, agentId });
  let recoveredCount = 0;
  for (const target of records) {
    const legacyDraftKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target,
    });
    const legacyDraft = await useDraftStore
      .getState()
      .hydrateDraftInput({ draftKey: legacyDraftKey });
    if (legacyDraft && hasDraftContent(legacyDraft)) {
      const migrated = await migrateDraftToOrdinaryComposer({
        targetDraftKey,
        incoming: legacyDraft,
        notifyComposer: true,
      });
      if (!migrated.ok) {
        const remaining = useDecisionRecoveryStore.getState().byScope[scope]?.length ?? 0;
        return { recoveredCount, remainingCount: remaining, failed: true };
      }
      recoveredCount += 1;
    }
    useDecisionRecoveryStore.getState().remove(scope, target.recoveryId);
    useDraftStore.getState().clearDraftInput({ draftKey: legacyDraftKey, lifecycle: "abandoned" });
  }
  const remaining = useDecisionRecoveryStore.getState().byScope[scope]?.length ?? 0;
  return { recoveredCount, remainingCount: remaining, failed: false };
}

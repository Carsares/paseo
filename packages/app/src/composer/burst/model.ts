import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useMemo } from "react";
import { create } from "zustand";
import { retainAttachmentForGarbageCollection } from "@/attachments/service";
import { agentBurstScope, finishBurstSubmission } from "@/composer/submit";
import { buildTopicAgentKey } from "@/stores/topic-stream-view-store";

export interface BurstInput<A> {
  text: string;
  attachments: A[];
}

export interface BurstSegment<A> extends BurstInput<A> {
  id: string;
}

interface Draft<A = unknown> {
  groupId: string | null;
  segments: BurstSegment<A>[];
  previous?: Draft<A>;
  releaseStagedAttachments?: () => void;
}

interface DraftBoxes<A = unknown> {
  selected: string | null;
  byDestination: ReadonlyMap<string | null, Draft<A>>;
}

const EMPTY_DRAFT: Draft<never> = { groupId: null, segments: [] };
const EMPTY_BOXES: DraftBoxes = { selected: null, byDestination: new Map() };
const useDrafts = create<ReadonlyMap<string, DraftBoxes>>(() => new Map());

type StashResult = "written" | "occupied" | "busy" | "changed" | "failed";
type StashStorage = Pick<typeof AsyncStorage, "getItem" | "setItem" | "removeItem">;

export function createBurstTextStash(storage: StashStorage) {
  const useSlots = create<ReadonlyMap<string, string>>(() => new Map());
  const working = new Set<string>();
  const key = (owner: string) => `paseo:composer-stash:${owner}`;
  function publish(owner: string, text: string | null) {
    useSlots.setState((slots) => {
      if ((slots.get(owner) ?? null) === text) return slots;
      const next = new Map(slots);
      if (text === null) next.delete(owner);
      else next.set(owner, text);
      return next;
    }, true);
  }
  async function run(owner: string, update?: (text: string | null) => Promise<StashResult>) {
    if (working.has(owner)) return "busy";
    working.add(owner);
    try {
      const current = await storage.getItem(key(owner));
      publish(owner, current);
      return update ? await update(current) : "written";
    } catch {
      return "failed";
    } finally {
      working.delete(owner);
    }
  }
  return {
    useSlots,
    load: (owner: string) => run(owner),
    write: (owner: string, text: string) =>
      run(owner, async (current) => {
        if (current !== null) return "occupied";
        await storage.setItem(key(owner), text);
        publish(owner, text);
        return "written";
      }),
    restore: (owner: string, expected: string, apply: (text: string) => boolean) =>
      run(owner, async (current) => {
        if (current !== expected || !apply(current)) return "changed";
        // Apply first so a storage failure leaves a recoverable copy instead of losing text.
        await storage.removeItem(key(owner));
        publish(owner, null);
        return "written";
      }),
  };
}

const burstTextStash = createBurstTextStash(AsyncStorage);

export function useBurstTextStash(owner: string, enabled: boolean) {
  const text = burstTextStash.useSlots((slots) => slots.get(owner));
  useEffect(() => {
    if (enabled) void burstTextStash.load(owner);
  }, [enabled, owner]);
  return {
    text,
    write: burstTextStash.write,
    restore: burstTextStash.restore,
  };
}
let nextSegmentId = 0;
let nextGroupId = 0;

function hasContent(input: BurstInput<unknown>): boolean {
  return input.text.trim().length > 0 || input.attachments.length > 0;
}

function readBoxes(scope: string): DraftBoxes {
  return useDrafts.getState().get(scope) ?? EMPTY_BOXES;
}

export function isCurrentBurstSelection(
  scope: string,
  destination: string | null,
  segments: readonly BurstSegment<unknown>[],
): boolean {
  const boxes = readBoxes(scope);
  const selected = boxes.byDestination.get(boxes.selected) ?? EMPTY_DRAFT;
  return boxes.selected === destination && selected.segments === segments;
}

function hasStagedParts(boxes: DraftBoxes): boolean {
  for (const draft of boxes.byDestination.values()) {
    for (let entry: Draft | undefined = draft; entry; entry = entry.previous) {
      if (entry.segments.length > 0) return true;
    }
  }
  return false;
}

function parseScope(scope: string): unknown[] {
  try {
    const value: unknown = JSON.parse(scope);
    if (Array.isArray(value)) return value;
  } catch {
    // Some callers use an opaque scope rather than a JSON tuple.
  }
  return [];
}

function topicDraftOwnerPrefix(serverId: string, workspaceId: string, agentId: string) {
  // Match the first three complete fields of buildTopicReplyDraftKey, including JSON escaping.
  return `topic:${JSON.stringify([serverId, workspaceId, agentId]).slice(0, -1)},`;
}

/** Reads staged parts and their undo history even while Burst is turned off. */
export function hasAgentBurstDraft({
  serverId,
  workspaceId,
  agentId,
}: {
  serverId: string;
  workspaceId: string;
  agentId: string;
}): boolean {
  if (hasStagedParts(readBoxes(agentBurstScope(serverId, agentId)))) return true;

  const compactOwner = topicDraftOwnerPrefix(serverId, workspaceId, agentId);
  const inlineOwner = topicDraftOwnerPrefix(
    serverId,
    workspaceId,
    buildTopicAgentKey(serverId, agentId),
  );
  for (const [scope, boxes] of useDrafts.getState()) {
    let [kind, draftKey] = parseScope(scope);
    // Inline drafts awaiting verification wrap their base scope with the chosen delegation ID.
    if (typeof kind === "string" && kind.startsWith("[")) {
      [kind, draftKey] = parseScope(kind);
    }
    if (typeof draftKey !== "string") continue;
    if (kind === "compact-topic-composer" && draftKey.startsWith(compactOwner)) {
      if (hasStagedParts(boxes)) return true;
    }
    if (kind === "topic-inline-burst" && draftKey.startsWith(inlineOwner)) {
      if (hasStagedParts(boxes)) return true;
    }
  }
  return false;
}

function writeBoxes(scope: string, boxes: DraftBoxes) {
  useDrafts.setState((drafts) => {
    const next = new Map(drafts);
    if (boxes.byDestination.size === 0) next.delete(scope);
    else next.set(scope, boxes);
    return next;
  }, true);
}

function updateBox(scope: string, destination: string | null, draft: Draft, select = false) {
  const boxes = readBoxes(scope);
  const byDestination = new Map(boxes.byDestination);
  if (draft === EMPTY_DRAFT) byDestination.delete(destination);
  else byDestination.set(destination, draft);
  let selected = select ? destination : boxes.selected;
  if (!byDestination.has(selected)) {
    selected = byDestination.keys().next().value ?? null;
  }
  writeBoxes(scope, { selected, byDestination });
}

function getMetadataId(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || !metadata || !("id" in metadata)) return;
  if (typeof metadata.id === "string") return metadata.id;
}

function attachmentStorageId(attachment: unknown): string | undefined {
  if (typeof attachment !== "object" || !attachment || !("kind" in attachment)) return;
  if (attachment.kind === "image" && "metadata" in attachment) {
    return getMetadataId(attachment.metadata);
  }
  if (attachment.kind === "browser_element" && "attachment" in attachment) {
    const element = attachment.attachment;
    if (typeof element === "object" && element && "screenshot" in element) {
      return getMetadataId(element.screenshot);
    }
  }
}

function retainAttachments(attachments: readonly unknown[]): (() => void) | undefined {
  const ids = new Set(attachments.map(attachmentStorageId).filter((id) => id !== undefined));
  const release = [...ids].map(retainAttachmentForGarbageCollection);
  if (release.length) return () => release.forEach((free) => free());
}

function actionsFor<A>(scope: string) {
  const current = () => {
    const { selected, byDestination } = readBoxes(scope);
    return byDestination.get(selected) ?? EMPTY_DRAFT;
  };
  const updateSelected = (draft: Draft) => updateBox(scope, readBoxes(scope).selected, draft);
  const resetBox = (destination: string | null, draft: Draft) => {
    if (draft === EMPTY_DRAFT) return;
    const discardedGroups = new Set<string>();
    for (let entry: Draft | undefined = draft; entry; entry = entry.previous) {
      entry.releaseStagedAttachments?.();
      if (entry.groupId) discardedGroups.add(entry.groupId);
    }
    discardedGroups.forEach(finishBurstSubmission);
    updateBox(scope, destination, EMPTY_DRAFT);
  };
  return {
    stage(
      input: BurstInput<A>,
      destination: string | null = readBoxes(scope).selected,
    ): BurstSegment<A> | undefined {
      if (!hasContent(input)) return;
      const previous = readBoxes(scope).byDestination.get(destination) ?? EMPTY_DRAFT;
      const segment = {
        id: String(++nextSegmentId),
        text: input.text,
        attachments: [...input.attachments],
      };
      updateBox(
        scope,
        destination,
        {
          groupId: previous.groupId ?? `burst-${++nextGroupId}`,
          segments: [...previous.segments, segment],
          previous,
          releaseStagedAttachments: retainAttachments(segment.attachments),
        },
        true,
      );
      return segment;
    },
    selectDestination(destination: string | null): void {
      const boxes = readBoxes(scope);
      if (destination === boxes.selected || !boxes.byDestination.has(destination)) return;
      writeBoxes(scope, { ...boxes, selected: destination });
    },
    edit(id: string, text: string, attachments?: A[]): void {
      const previous = current();
      const segment = previous.segments.find((candidate) => candidate.id === id);
      if (!segment) return;
      const nextAttachments = attachments ?? segment.attachments;
      if (segment.text === text && nextAttachments === segment.attachments) return;
      if (!hasContent({ text, attachments: nextAttachments })) {
        const segments = previous.segments.filter((candidate) => candidate.id !== id);
        updateSelected({
          segments,
          previous,
          groupId: segments.length ? previous.groupId : null,
        });
        return;
      }
      updateSelected({
        groupId: previous.groupId,
        segments: previous.segments.map((candidate) =>
          candidate === segment ? { ...segment, text, attachments: nextAttachments } : candidate,
        ),
        previous,
      });
    },
    remove(id: string): void {
      const previous = current();
      const segments = previous.segments.filter((segment) => segment.id !== id);
      if (segments.length === previous.segments.length) return;
      updateSelected({ segments, previous, groupId: segments.length ? previous.groupId : null });
    },
    clear(): void {
      const previous = current();
      if (previous.segments.length) updateSelected({ groupId: null, segments: [], previous });
    },
    undo(): void {
      const draft = current();
      if (!draft.previous) return;
      draft.releaseStagedAttachments?.();
      if (draft.groupId && draft.groupId !== draft.previous.groupId) {
        finishBurstSubmission(draft.groupId);
      }
      updateSelected(draft.previous);
    },
    reset(): void {
      resetBox(readBoxes(scope).selected, current());
    },
    resetIfCurrent(
      destination: string | null,
      groupId: string,
      segments: readonly BurstSegment<A>[],
    ): boolean {
      const draft = readBoxes(scope).byDestination.get(destination);
      if (draft?.groupId !== groupId || draft.segments !== segments) return false;
      resetBox(destination, draft);
      return true;
    },
  };
}

// The selected destination is shared with readers such as the panel's quote destination banner.
export function useBurstDraft<A>(scope: string) {
  const boxes = useDrafts((drafts) => drafts.get(scope) ?? EMPTY_BOXES) as DraftBoxes<A>;
  const draft = boxes.byDestination.get(boxes.selected) ?? EMPTY_DRAFT;
  const actions = useMemo(() => actionsFor<A>(scope), [scope]);
  return {
    segments: draft.segments,
    groupId: draft.groupId,
    destination: boxes.selected,
    boxes: boxes.byDestination,
    canUndo: draft.previous !== undefined,
    ...actions,
  };
}

export function buildBurstPayload<A>(
  segments: readonly BurstSegment<A>[],
  tail: BurstInput<A>,
  describeAttachment: (attachment: A) => string,
): { text: string; attachments: A[]; count: number } {
  const parts = [...segments, tail].filter(hasContent);
  const count = parts.length;
  if (count <= 1) {
    return { text: parts[0]?.text ?? "", attachments: [...(parts[0]?.attachments ?? [])], count };
  }

  const attachments: A[] = [];
  const text = parts
    .map((part, index) => {
      const references = part.attachments.map((attachment) => {
        attachments.push(attachment);
        return `#${attachments.length} ${JSON.stringify(describeAttachment(attachment))}`;
      });
      const lines = [`Part ${index + 1}:`];
      if (part.text.trim()) lines.push(part.text);
      if (references.length) lines.push(`Attachments: ${references.join(", ")}`);
      return lines.join("\n");
    })
    .join("\n\n");
  return { text, attachments, count };
}

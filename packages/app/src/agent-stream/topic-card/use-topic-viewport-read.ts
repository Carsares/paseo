import { createContext, useContext, useEffect, useMemo, useRef } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppActivelyFocused } from "@/hooks/use-app-visible";
import { useStableEvent } from "@/hooks/use-stable-event";

export const TOPIC_VIEWPORT_AUTO_READ_MS = 700;
export const ENTRY_VIEWPORT_AUTO_READ_MAX_RETRIES = 2;
export const ENTRY_VIEWPORT_AUTO_READ_RETRY_BACKOFF_MS = 1500;

export interface SeenTopicWatermark {
  /** Highest seen main-timeline seq (null when only thread entries or unsequenced items were seen). */
  seq: number | null;
  /** Highest seen timestamp (ms) across actually visible unread replies. */
  timestampMs: number;
  /** IDs of actually visible unread items for legacy-host fallback. */
  fallbackItemIds: string[];
}

export interface TopicViewportReadCapEntry {
  epoch: string | null;
  seq: number | null;
  timestampMs: number;
  fallbackItemIds: readonly string[];
}

export interface TopicViewportReadCap {
  /** When true, viewport auto-read waits for workspace readiness and optional per-topic cap. */
  active: boolean;
  /**
   * Workspace data loaded without error and initial entry auto-read settled;
   * false blocks viewport auto-read while loading, failed, or before entry auto-read completes.
   */
  ready: boolean;
  /**
   * Optional per-topic upper bound. When `null`, entry auto-read has settled and explicitly
   * expanded/visible conclusions can be marked read normally by viewport dwell.
   */
  topicsByKey: ReadonlyMap<string, TopicViewportReadCapEntry> | null;
}

export const TopicViewportReadCapContext = createContext<TopicViewportReadCap | null>(null);

export function clampSeenTopicWatermark(input: {
  topicKey: string;
  epoch?: string | null;
  seenWatermark: SeenTopicWatermark | null;
  cap: TopicViewportReadCap | null;
}): SeenTopicWatermark | null {
  const { topicKey, epoch, seenWatermark, cap } = input;
  if (!seenWatermark) return null;
  if (!cap || !cap.active) return seenWatermark;
  if (!cap.ready) return null;
  if (cap.topicsByKey === null) return seenWatermark;

  const entry = cap.topicsByKey.get(topicKey);
  if (!entry) return null;
  if (typeof epoch === "string" && entry.epoch !== null && epoch !== entry.epoch) {
    return null;
  }

  const allowedIds = new Set(entry.fallbackItemIds);
  const clampedFallbackIds = seenWatermark.fallbackItemIds.filter((id) => allowedIds.has(id));
  if (seenWatermark.fallbackItemIds.length > 0 && clampedFallbackIds.length === 0) {
    return null;
  }

  const clampedSeq =
    seenWatermark.seq !== null && entry.seq !== null
      ? Math.min(seenWatermark.seq, entry.seq)
      : null;
  const clampedTimestampMs =
    seenWatermark.timestampMs > 0 && entry.timestampMs > 0
      ? Math.min(seenWatermark.timestampMs, entry.timestampMs)
      : 0;

  if (clampedSeq === null && clampedTimestampMs <= 0) return null;
  return {
    seq: clampedSeq,
    timestampMs: clampedTimestampMs,
    fallbackItemIds: clampedFallbackIds,
  };
}

export interface UseTopicViewportReadInput {
  enabled: boolean;
  isPaneFocused: boolean;
  hasUnread: boolean;
  topicKey: string;
  epoch?: string | null;
  /**
   * Measured watermark covering ONLY unread content currently visible inside the viewport.
   * Must be `null` whenever the card or its unread replies have not yet been laid out or are
   * outside the viewport, preventing unmeasured/off-screen unread replies from being swallowed.
   */
  seenWatermark: SeenTopicWatermark | null;
  onAutoMarkRead: (input: {
    topicKey: string;
    epoch?: string | null;
    seq: number | null;
    timestampMs: number;
    fallbackItemIds: string[];
  }) => void;
}

/**
 * Advances a topic's read watermark only after its measured unread region remains genuinely
 * visible inside an active, focused panel for TOPIC_VIEWPORT_AUTO_READ_MS (700ms), bounded by
 * the active workspace-entry read snapshot cap when present. Stops immediately whenever the
 * retained panel hides, the app loses focus, or the region scrolls out.
 */
export function useTopicViewportRead({
  enabled,
  isPaneFocused,
  hasUnread,
  topicKey,
  epoch,
  seenWatermark,
  onAutoMarkRead,
}: UseTopicViewportReadInput): void {
  const isRetainedPanelActive = useRetainedPanelActive();
  const isAppVisible = useAppActivelyFocused();
  const cap = useContext(TopicViewportReadCapContext);
  const markRead = useStableEvent(onAutoMarkRead);
  const lastMarkedKeyRef = useRef<string | null>(null);

  const boundedWatermark = useMemo(
    () => clampSeenTopicWatermark({ topicKey, epoch, seenWatermark, cap }),
    [cap, epoch, seenWatermark, topicKey],
  );

  const shouldSchedule =
    enabled &&
    isPaneFocused &&
    isRetainedPanelActive &&
    isAppVisible &&
    hasUnread &&
    boundedWatermark !== null;

  const seq = boundedWatermark?.seq ?? null;
  const timestampMs = boundedWatermark?.timestampMs ?? 0;
  const fallbackIdsKey = JSON.stringify(boundedWatermark?.fallbackItemIds ?? []);
  const watermarkToken = JSON.stringify([topicKey, epoch, seq, timestampMs, fallbackIdsKey]);

  useEffect(() => {
    if (!shouldSchedule) return;
    if (lastMarkedKeyRef.current === watermarkToken) return;
    const timer = setTimeout(() => {
      lastMarkedKeyRef.current = watermarkToken;
      markRead({
        topicKey,
        ...(epoch === undefined ? {} : { epoch }),
        seq,
        timestampMs,
        fallbackItemIds: JSON.parse(fallbackIdsKey) as string[],
      });
    }, TOPIC_VIEWPORT_AUTO_READ_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [epoch, fallbackIdsKey, markRead, seq, shouldSchedule, timestampMs, topicKey, watermarkToken]);
}

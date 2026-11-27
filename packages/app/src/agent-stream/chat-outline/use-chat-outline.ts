import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { AgentTimelinePromptIndexPayload } from "@getpaseo/client/internal/daemon-client";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { planTimelinePromptJump } from "@/timeline/timeline-sync-plan";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import type { StreamReadingAnchor, StreamViewportHandle } from "../strategy";
import {
  createActivePromptPublisher,
  createChatOutlinePreviewResolver,
  resolveActivePromptReadingState,
  shouldAcceptPromptIndexEpoch,
  type ActivePromptSource,
  type ChatOutlinePrompt,
} from "./model";

export function shouldTrackChatOutline(input: {
  isNative: boolean;
  railEnabled: boolean;
  supportsPromptIndex: boolean;
}): boolean {
  return input.supportsPromptIndex || (!input.isNative && input.railEnabled);
}

const NO_PROMPTS: ChatOutlinePrompt[] = [];
const NO_STREAM_ITEMS: StreamItem[] = [];

type JumpTarget = { seq: number } | { anchor: StreamReadingAnchor };

interface PendingPromptJump {
  target: JumpTarget;
  abort: AbortController;
  origin: StreamReadingAnchor | null;
  originPromptSeq: number | null;
  fetchSettled: boolean;
  hasScrolled: boolean;
  unsubscribe?: () => void;
}

export interface UseChatOutlineInput {
  agentId: string;
  serverId: string;
  timelineEpoch: string | null;
  tail: StreamItem[];
  head: StreamItem[] | undefined;
  enabled: boolean;
  isActive?: boolean;
  panelId?: string;
  viewportRef: RefObject<StreamViewportHandle | null>;
  onJumpError: () => void;
  // Message ids of the history the viewport has mounted. Live head messages are always mounted.
  mountedHistoryMessageIds?: ReadonlySet<string>;
  revealLoadedMessage?: (messageId: string) => boolean;
}

export interface ChatOutline {
  prompts: ChatOutlinePrompt[];
  activePrompt: ActivePromptSource;
  jumpToPrompt: (seq: number) => void;
  returnPromptOrdinal: number | null;
  canReturn: boolean;
  returnToReadingPosition: () => void;
  cancelJump: () => void;
  isPromptLoaded: (seq: number) => boolean;
  reportReadingPosition: (seq: number | null, isReadingPromptRow?: boolean) => void;
}

function latestPromptSeqIn(items: StreamItem[], timelineEpoch: string | null): number {
  let latest = -1;
  for (const item of items) {
    if (item.kind === "user_message" && item.timelineCursor?.epoch === timelineEpoch) {
      latest = Math.max(latest, item.timelineCursor.seq);
    }
  }
  return latest;
}

function findLoadedItem(
  tail: StreamItem[],
  head: StreamItem[],
  predicate: (item: StreamItem) => boolean,
): StreamItem | undefined {
  return tail.find(predicate) ?? head.find(predicate);
}

function findJumpMessageId(input: {
  target: JumpTarget;
  tail: StreamItem[];
  head: StreamItem[];
  timelineEpoch: string | null;
}): string | undefined {
  const { target, tail, head, timelineEpoch } = input;
  if ("anchor" in target) return target.anchor.messageId;
  const prompt = findLoadedItem(
    tail,
    head,
    (item) =>
      item.kind === "user_message" &&
      item.timelineCursor?.epoch === timelineEpoch &&
      item.timelineCursor?.seq === target.seq,
  );
  return prompt?.id;
}

export function useChatOutline({
  agentId,
  serverId,
  timelineEpoch,
  tail,
  head,
  enabled,
  isActive = true,
  panelId,
  viewportRef,
  onJumpError,
  mountedHistoryMessageIds,
  revealLoadedMessage,
}: UseChatOutlineInput): ChatOutline {
  const store = getHostRuntimeStore();
  const canRequestIndex = enabled && timelineEpoch !== null;
  const subscribeToHost = useCallback(
    (listener: () => void) => (canRequestIndex ? store.subscribe(serverId, listener) : () => {}),
    [canRequestIndex, serverId, store],
  );
  const onlineConnectionEpoch = useSyncExternalStore(
    subscribeToHost,
    () => {
      if (!canRequestIndex) return null;
      const snapshot = store.getSnapshot(serverId);
      return snapshot?.connectionStatus === "online" ? snapshot.connectionEpoch : null;
    },
    () => null,
  );
  const timeline = useMemo(
    () => ({ agentId, serverId, timelineEpoch, panelId }),
    [agentId, serverId, timelineEpoch, panelId],
  );
  const [indexedTimeline, setIndexedTimeline] = useState<{
    timeline: typeof timeline;
    index: AgentTimelinePromptIndexPayload;
  } | null>(null);
  const [jumpRevision, setJumpRevision] = useState(0);
  const currentJump = useRef<PendingPromptJump | null>(null);
  const rollback = useRef<AbortController | null>(null);
  const [returnPosition, setReturnPosition] = useState<{
    timeline: typeof timeline;
    anchor: StreamReadingAnchor;
    promptSeq: number | null;
  } | null>(null);
  const savedReturn = returnPosition?.timeline === timeline ? returnPosition : null;
  const [activePrompt] = useState(createActivePromptPublisher);
  const readingPosition = useRef<{
    timeline: typeof timeline;
    seq: number | null;
    isPromptRow: boolean;
  } | null>(null);
  const nextIndexRequestIdRef = useRef(0);
  // A disabled outline skips the timeline scan on each delta.
  const loadedTail = enabled ? tail : NO_STREAM_ITEMS;
  const loadedHead = enabled ? (head ?? NO_STREAM_ITEMS) : NO_STREAM_ITEMS;
  const index = enabled && indexedTimeline?.timeline === timeline ? indexedTimeline.index : null;
  const resolvePreviews = useMemo(
    () => (index ? createChatOutlinePreviewResolver(index) : null),
    [index],
  );
  const prompts = useMemo(
    () => (resolvePreviews ? resolvePreviews(loadedTail, loadedHead) : NO_PROMPTS),
    [loadedHead, loadedTail, resolvePreviews],
  );

  // The viewed timeline already owns live delivery and reconnect catch-up. Its complete
  // loaded items (including rows outside the mounted window) invalidate the prompt index.
  // Only the head changes per streamed delta, so the tail's contribution is memoized.
  const tailPromptSeq = useMemo(
    () => latestPromptSeqIn(loadedTail, timelineEpoch),
    [loadedTail, timelineEpoch],
  );
  const latestPromptSeq = Math.max(tailPromptSeq, latestPromptSeqIn(loadedHead, timelineEpoch));

  // Only a timeline the daemon has served can be indexed. A draft's optimistic stream has no
  // epoch, and its id names no agent the daemon knows.
  useEffect(() => {
    const epoch = timeline.timelineEpoch;
    if (!enabled || epoch === null) {
      setIndexedTimeline(null);
      return;
    }
    // Reconnect can keep the same client and leave the viewed timeline unchanged.
    if (onlineConnectionEpoch === null) return;
    const client = store.getClient(timeline.serverId);
    if (!client) return;
    let active = true;
    const requestId = ++nextIndexRequestIdRef.current;
    void client
      .listAgentTimelinePrompts(timeline.agentId)
      .then((payload) => {
        if (
          active &&
          requestId === nextIndexRequestIdRef.current &&
          shouldAcceptPromptIndexEpoch(epoch, payload.epoch)
        ) {
          setIndexedTimeline({ timeline, index: payload });
        }
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [enabled, latestPromptSeq, onlineConnectionEpoch, store, timeline]);

  // The transcript resolves display rows (including Markdown blocks and plugin cards) to
  // timeline positions. The outline uses the complete index, including unloaded prompts.
  const publishActivePrompt = useStableEvent(() => {
    const reading = readingPosition.current;
    if (reading?.timeline !== timeline) {
      activePrompt.publish(null);
      return;
    }
    const { activeSeq, isPromptScrolledAbove } = resolveActivePromptReadingState(
      prompts,
      reading.seq,
      reading.isPromptRow,
    );
    activePrompt.publish(activeSeq, isPromptScrolledAbove);
  });

  const reportReadingPosition = useStableEvent(
    (seq: number | null, isPromptRow: boolean = false) => {
      const current = readingPosition.current;
      if (
        current?.timeline === timeline &&
        current.seq === seq &&
        current.isPromptRow === isPromptRow
      ) {
        return;
      }
      readingPosition.current = { timeline, seq, isPromptRow };
      publishActivePrompt();
    },
  );

  const cancelJump = useCallback(() => {
    rollback.current?.abort();
    rollback.current = null;
    const request = currentJump.current;
    if (!request) return;
    currentJump.current = null;
    request.unsubscribe?.();
    request.abort.abort();
  }, []);

  useLayoutEffect(() => cancelJump, [timeline, enabled, isActive, cancelJump]);

  // A stationary reader may report before the prompt index arrives.
  useEffect(() => {
    publishActivePrompt();
  }, [prompts, publishActivePrompt, timeline]);

  const finishJump = useStableEvent((request: PendingPromptJump, landed: boolean) => {
    if (currentJump.current !== request || !isActive) return;
    currentJump.current = null;
    request.unsubscribe?.();
    if (!landed) {
      // A failed lookup must also undo movement left by a superseded jump.
      const before = request.origin;
      const viewport = viewportRef.current;
      const now = viewport?.captureReadingAnchor?.();
      if (
        before &&
        (now?.rowId !== before.rowId || Math.abs(now.viewportOffset - before.viewportOffset) > 1)
      ) {
        const restore = new AbortController();
        rollback.current = restore;
        const clear = () => {
          if (rollback.current === restore) rollback.current = null;
        };
        const accepted = viewport?.scrollToMessage?.(before.messageId, undefined, {
          signal: restore.signal,
          readingAnchor: before,
          onSettled: clear,
        });
        if (accepted !== true) clear();
      }
      onJumpError();
      return;
    }
    if ("anchor" in request.target) {
      setReturnPosition(null);
    } else {
      const { origin, originPromptSeq } = request;
      if (origin) {
        setReturnPosition((saved) =>
          saved?.timeline === timeline
            ? saved
            : { timeline, anchor: origin, promptSeq: originPromptSeq },
        );
      }
    }
  });

  useEffect(() => {
    const request = currentJump.current;
    if (!request || request.hasScrolled) return;
    const target = request.target;
    const messageId = findJumpMessageId({
      target,
      tail: loadedTail,
      head: loadedHead,
      timelineEpoch,
    });
    if (!messageId) {
      if (request.fetchSettled) finishJump(request, false);
      return;
    }
    const isMounted =
      !mountedHistoryMessageIds ||
      mountedHistoryMessageIds.has(messageId) ||
      loadedHead.some((item) => getStreamItemMessageId(item) === messageId);
    if (!isMounted) {
      if (!revealLoadedMessage?.(messageId) && request.fetchSettled) finishJump(request, false);
      return;
    }
    request.hasScrolled = true;
    const accepted = viewportRef.current?.scrollToMessage?.(messageId, undefined, {
      signal: request.abort.signal,
      readingAnchor: "anchor" in target ? target.anchor : undefined,
      onSettled: (landed) => finishJump(request, landed),
    });
    if (accepted === false || !viewportRef.current?.scrollToMessage) {
      request.hasScrolled = false;
      finishJump(request, false);
    }
  }, [
    finishJump,
    loadedHead,
    loadedTail,
    mountedHistoryMessageIds,
    jumpRevision,
    revealLoadedMessage,
    timelineEpoch,
    viewportRef,
  ]);

  const startJump = useStableEvent((target: JumpTarget, fetchSettled: boolean) => {
    const viewport = viewportRef.current;
    const previous = currentJump.current;
    const origin = previous?.origin ?? viewport?.captureReadingAnchor?.() ?? null;
    const originPromptSeq = previous
      ? previous.originPromptSeq
      : activePrompt.getReadingState().activeSeq;
    cancelJump();
    const request: PendingPromptJump = {
      target,
      abort: new AbortController(),
      origin,
      originPromptSeq,
      fetchSettled,
      hasScrolled: false,
      unsubscribe: viewport?.subscribeToScrollIntent?.(cancelJump),
    };
    currentJump.current = request;
    setJumpRevision((revision) => revision + 1);
    return request;
  });

  const loadedTailPromptSeqs = useMemo(() => {
    const seqs = new Set<number>();
    for (const item of loadedTail) {
      if (item.kind === "user_message" && item.timelineCursor?.epoch === timelineEpoch) {
        seqs.add(item.timelineCursor.seq);
      }
    }
    return seqs;
  }, [loadedTail, timelineEpoch]);
  const isPromptLoaded = useStableEvent(
    (seq: number) =>
      loadedTailPromptSeqs.has(seq) ||
      loadedHead.some(
        (item) =>
          item.kind === "user_message" &&
          item.timelineCursor?.epoch === timelineEpoch &&
          item.timelineCursor.seq === seq,
      ),
  );
  const jumpToPrompt = useStableEvent((seq: number) => {
    if (!isActive || !index || !prompts.some((prompt) => prompt.seq === seq)) return;
    const loaded = isPromptLoaded(seq);
    const request = startJump({ seq }, loaded);
    if (loaded) return;
    void store
      .fetchAgentTimeline(serverId, agentId, planTimelinePromptJump({ epoch: index.epoch, seq }), {
        canApply: (page) =>
          currentJump.current === request &&
          !page.error &&
          page.epoch === index.epoch &&
          page.entries.some((entry) => entry.seqEnd === seq && entry.item.type === "user_message"),
      })
      .then(() => {
        if (currentJump.current !== request || request.hasScrolled) return undefined;
        request.fetchSettled = true;
        // The response applies the page to the viewed store before resolving. The
        // effect runs after that page and this signal have committed together.
        setJumpRevision((revision) => revision + 1);
        return undefined;
      })
      .catch(() => finishJump(request, false));
  });

  const returnToReadingPosition = useStableEvent(() => {
    if (isActive && savedReturn) startJump({ anchor: savedReturn.anchor }, true);
  });

  const returnIndex = prompts.findIndex((prompt) => prompt.seq === savedReturn?.promptSeq);
  return {
    prompts,
    activePrompt,
    jumpToPrompt,
    reportReadingPosition,
    cancelJump,
    returnToReadingPosition,
    isPromptLoaded,
    canReturn: isActive && Boolean(savedReturn),
    returnPromptOrdinal: returnIndex >= 0 ? returnIndex + 1 : null,
  };
}

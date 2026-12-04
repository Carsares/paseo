import { useEffect, useMemo, useRef } from "react";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { isWeb } from "@/constants/platform";
import { createAgentAttentionController } from "@/utils/agent-attention";
import { useAppActivelyFocused } from "@/hooks/use-app-visible";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useOptionalTopicMessageJumpStore } from "@/agent-stream/topic-message-jump-store";

const RECENT_USER_GESTURE_WINDOW_MS = 250;
let lastWebUserGestureMs = 0;

if (isWeb && typeof window !== "undefined") {
  const recordUserGesture = () => {
    lastWebUserGestureMs = Date.now();
  };
  window.addEventListener("pointerdown", recordUserGesture, { capture: true, passive: true });
  window.addEventListener("mousedown", recordUserGesture, { capture: true, passive: true });
  window.addEventListener("touchstart", recordUserGesture, { capture: true, passive: true });
  window.addEventListener("keydown", recordUserGesture, { capture: true, passive: true });
}

function hasRecentExplicitUserInputFocusGesture(enteredAtMs: number): boolean {
  if (!isWeb || typeof window === "undefined") return true;
  return (
    lastWebUserGestureMs > enteredAtMs &&
    Date.now() - lastWebUserGestureMs <= RECENT_USER_GESTURE_WINDOW_MS
  );
}

type AttentionReason = "finished" | "error" | "permission" | null | undefined;

interface UseAgentAttentionClearParams {
  agentId: string | null | undefined;
  workspaceId?: string;
  client: DaemonClient | null;
  isConnected: boolean;
  isAgentDataReady: boolean;
  requiresAttention: boolean;
  attentionReason: AttentionReason;
  attentionTimestampMs?: number | null;
  attentionTimestampIso?: string | null;
  /** True when the host supports guarded `{ workspaceId, attentionTimestamp }` clear_agent_attention. */
  supportsGuardedAttentionClear?: boolean;
  isScreenFocused: boolean;
  focusRequest: object | null;
  /** When true (topic-stream main control with per-topic read state), focus and interactions do not wipe unread attention. */
  suppressFocusClear?: boolean;
  /** When true, workspace-entry auto-read owns focus-entry clearing while explicit user interactions still clear. */
  suppressAutoFocusClear?: boolean;
  onError: (error: unknown) => void;
}

interface AgentAttentionClearController {
  clearOnInputFocus: () => void;
  clearOnUserInteraction: () => void;
  clearOnPromptSend: () => void;
}

interface EntryAttentionBound {
  agentId: string;
  maxTimestampMs: number | null;
  attentionTimestampIso: string | null;
}

function isWithinEntryAttentionBound(
  bound: EntryAttentionBound | null,
  agentId: string | null | undefined,
  attentionReason: AttentionReason,
  attentionTimestampMs: number | null,
): boolean {
  if (attentionReason !== "finished" || !bound || bound.agentId !== agentId) return false;
  if (bound.maxTimestampMs === null) return false;
  return attentionTimestampMs === null || attentionTimestampMs <= bound.maxTimestampMs;
}

function updateEntryAttentionBound(input: {
  isScreenFocused: boolean;
  agentId: string | null | undefined;
  requiresAttention: boolean;
  attentionReason: AttentionReason;
  attentionTimestampMs: number | null;
  attentionTimestampIso: string | null;
  wasScreenFocused: boolean;
  currentBound: EntryAttentionBound | null;
}): { wasScreenFocused: boolean; nextBound: EntryAttentionBound | null; resetNavigation: boolean } {
  if (!input.isScreenFocused || !input.agentId) {
    return { wasScreenFocused: false, nextBound: null, resetNavigation: true };
  }
  if (!input.wasScreenFocused || input.currentBound?.agentId !== input.agentId) {
    const isFinished = input.requiresAttention && input.attentionReason === "finished";
    return {
      wasScreenFocused: true,
      nextBound: {
        agentId: input.agentId,
        maxTimestampMs: isFinished ? input.attentionTimestampMs : null,
        attentionTimestampIso: isFinished ? input.attentionTimestampIso : null,
      },
      resetNavigation: false,
    };
  }
  return {
    wasScreenFocused: input.wasScreenFocused,
    nextBound: input.currentBound,
    resetNavigation: false,
  };
}

export function useAgentAttentionClear({
  agentId,
  workspaceId,
  client,
  isConnected,
  isAgentDataReady,
  requiresAttention,
  attentionReason,
  attentionTimestampMs = null,
  attentionTimestampIso = null,
  supportsGuardedAttentionClear = false,
  isScreenFocused,
  focusRequest,
  suppressFocusClear = false,
  suppressAutoFocusClear = false,
  onError,
}: UseAgentAttentionClearParams): AgentAttentionClearController {
  const jumpStore = useOptionalTopicMessageJumpStore();
  const navigationFocusAgent = useRef<string | null>(null);
  const entryBoundRef = useRef<EntryAttentionBound | null>(null);
  const wasScreenFocusedRef = useRef(false);
  const screenEnteredAtMsRef = useRef(Date.now());
  const liveAttentionTimestampRef = useRef<number | null>(attentionTimestampMs);
  liveAttentionTimestampRef.current = attentionTimestampMs;
  const liveAttentionIsoRef = useRef<string | null>(attentionTimestampIso);
  liveAttentionIsoRef.current = attentionTimestampIso;
  const interactionBypassRef = useRef(false);
  const isAppVisible = useAppActivelyFocused();
  const clearAttention = useStableEvent(async (id: string) => {
    if (!client) return;
    if (interactionBypassRef.current) {
      await client.clearAgentAttention(id);
      return;
    }
    const bound = entryBoundRef.current;
    if (
      !supportsGuardedAttentionClear ||
      !workspaceId ||
      !bound?.attentionTimestampIso ||
      liveAttentionIsoRef.current !== bound.attentionTimestampIso ||
      !isWithinEntryAttentionBound(bound, id, "finished", liveAttentionTimestampRef.current)
    ) {
      // Automatic foreground clear must never fall back to unconditional clear_agent_attention.
      return;
    }
    await client.clearAgentAttention(id, {
      workspaceId,
      attentionTimestamp: bound.attentionTimestampIso,
    });
  });
  const reportError = useStableEvent((error: unknown) => {
    // The timeline's reconnect status already explains a lost connection.
    if (error instanceof DaemonConnectionError && error.code === "DAEMON_CONNECTION_LOST") return;
    onError(error);
  });
  const controller = useMemo(
    () =>
      createAgentAttentionController({
        clear: async () => {
          if (agentId) await clearAttention(agentId);
        },
        onError: reportError,
      }),
    [agentId, clearAttention, reportError],
  );

  useEffect(() => {
    const boundUpdate = updateEntryAttentionBound({
      isScreenFocused,
      agentId,
      requiresAttention,
      attentionReason,
      attentionTimestampMs,
      attentionTimestampIso,
      wasScreenFocused: wasScreenFocusedRef.current,
      currentBound: entryBoundRef.current,
    });
    const enteredFocus =
      boundUpdate.wasScreenFocused &&
      (!wasScreenFocusedRef.current || entryBoundRef.current?.agentId !== agentId);
    wasScreenFocusedRef.current = boundUpdate.wasScreenFocused;
    entryBoundRef.current = boundUpdate.nextBound;
    if (enteredFocus) {
      screenEnteredAtMsRef.current = Date.now();
    }
    if (boundUpdate.resetNavigation) {
      navigationFocusAgent.current = null;
    }

    const focused = isScreenFocused && isAppVisible;
    // Message navigation can focus the chat even for an older report. Consume that focus
    // without queuing an unconditional clear while the agent state is still loading.
    if (focused && agentId && jumpStore?.consumeNavigationFocus(agentId)) {
      navigationFocusAgent.current = agentId;
    }
    const suppressFocus =
      suppressFocusClear ||
      suppressAutoFocusClear ||
      Boolean(agentId && navigationFocusAgent.current === agentId);
    const withinEntryBound = isWithinEntryAttentionBound(
      entryBoundRef.current,
      agentId,
      attentionReason,
      attentionTimestampMs,
    );
    controller.update({
      focused,
      ready: suppressFocus || Boolean(client && agentId && isConnected && isAgentDataReady),
      requiresAttention: requiresAttention && !suppressFocus && withinEntryBound,
      attentionReason,
      focusRequest,
    });
  }, [
    controller,
    client,
    agentId,
    isConnected,
    isAgentDataReady,
    isScreenFocused,
    isAppVisible,
    requiresAttention,
    attentionReason,
    attentionTimestampMs,
    attentionTimestampIso,
    focusRequest,
    suppressFocusClear,
    suppressAutoFocusClear,
    jumpStore,
  ]);

  const clearOnInteraction = useStableEvent(() => {
    if (suppressFocusClear) return;
    interactionBypassRef.current = true;
    try {
      controller.update({
        focused: isScreenFocused && isAppVisible,
        ready: Boolean(client && agentId && isConnected && isAgentDataReady),
        requiresAttention,
        attentionReason,
        focusRequest,
      });
      controller.focus();
    } finally {
      interactionBypassRef.current = false;
    }
  });
  const clearOnPromptSend = useStableEvent(() => {
    if (suppressFocusClear) return;
    clearOnInteraction();
  });
  const clearOnInputFocus = useStableEvent(() => {
    if (suppressFocusClear) return;
    if (!hasRecentExplicitUserInputFocusGesture(screenEnteredAtMsRef.current)) {
      // Programmatic mount auto-focus and window blur->focus restore are not explicit user reading.
      return;
    }
    if (
      agentId &&
      (navigationFocusAgent.current === agentId || jumpStore?.consumeNavigationFocus(agentId))
    ) {
      navigationFocusAgent.current = agentId;
      return;
    }
    clearOnInteraction();
  });
  return {
    clearOnInputFocus,
    clearOnUserInteraction: clearOnInteraction,
    clearOnPromptSend,
  };
}

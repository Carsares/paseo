import { useEffect, useMemo } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  hydrateMainTimelineFoldStore,
  useMainTimelineFoldStore,
} from "@/stores/main-timeline-fold-store";
import type { TurnPresentation } from "@/timeline/turn-liveness";
import type { StreamItem } from "@/types/stream";
import type { StreamPresentation } from "../presentation";
import { indexFoldOwnership, projectMainHistoryFold } from "./model";

interface UseMainHistoryFoldInput {
  enabled?: boolean;
  serverId: string;
  agentId: string;
  epoch: string | null;
  source: readonly StreamItem[];
  history: StreamItem[];
  presentation: StreamPresentation;
  turn: TurnPresentation;
  hasPendingPermission: boolean;
  onCollapse: () => void;
}

export function useMainHistoryFold(input: UseMainHistoryFoldInput) {
  const { enabled, serverId, agentId, epoch, source, history, turn, hasPendingPermission } = input;
  const { turns, readingRowReplacements } = input.presentation;
  const session = enabled && serverId ? JSON.stringify([serverId, agentId]) : null;
  const isReady = useMainTimelineFoldStore((state) => session !== null && state.isReady);
  const range = useMainTimelineFoldStore((state) =>
    session === null ? undefined : state.bySession[session],
  );
  useEffect(() => {
    if (session !== null) hydrateMainTimelineFoldStore();
  }, [session]);

  const ownership = useMemo(
    () => (session === null ? null : indexFoldOwnership(source)),
    [session, source],
  );
  const activeTurnId = turn.isActive ? turn.turnId : null;
  const pending = hasPendingPermission || (turn.isActive && !activeTurnId);
  const fold = useMemo(() => {
    if (!isReady || !epoch || !ownership) return null;
    return projectMainHistoryFold({
      history,
      turns,
      ownership,
      epoch,
      pending,
      activeTurnId,
      range,
    });
  }, [activeTurnId, epoch, history, isReady, ownership, pending, range, turns]);
  const control = fold?.control;
  const toggle = useStableEvent(() => {
    if (session === null || !control) return;
    if (!control.collapsed) input.onCollapse();
    useMainTimelineFoldStore.getState().setRange(session, control.collapsed ? null : control.range);
  });
  const revealMessage = useStableEvent((messageId: string): boolean => {
    if (session === null || !fold?.hiddenMessages?.has(messageId)) return false;
    useMainTimelineFoldStore.getState().setRange(session, null);
    return true;
  });
  const hiddenRows = fold?.hiddenRows;
  const replacements = useMemo(() => {
    if (!hiddenRows) return readingRowReplacements;
    return {
      get(id: string) {
        const replacement = readingRowReplacements.get(id);
        return hiddenRows.get(replacement ?? id) ?? replacement;
      },
    };
  }, [hiddenRows, readingRowReplacements]);

  return { control, toggle, revealMessage, replacements, visibleHistory: fold?.rows ?? history };
}

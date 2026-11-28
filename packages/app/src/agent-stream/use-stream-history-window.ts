import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { findMountedWindowStart, getMountedRecentStreamItems } from "./history-window";
import type { ReadingRowReplacements } from "./reading-anchor";
import { getResultVisibilitySummary } from "./result-visibility/model";

interface HistoryProjection {
  items: StreamItem[];
  replacements: ReadingRowReplacements;
}

interface WindowBoundary {
  scope: object | undefined;
  messageId: string | null;
}

export function indexHistoryWindowSource(items: StreamItem[]) {
  const byMessage = new Map<string, number>();
  const byEpoch = new Map<string, Map<number, number>>();
  for (const [index, item] of items.entries()) {
    const messageId = getStreamItemMessageId(item);
    if (!byMessage.has(messageId)) byMessage.set(messageId, index);
    const cursor = item.timelineCursor;
    if (!cursor) continue;
    let bySequence = byEpoch.get(cursor.epoch);
    if (!bySequence) {
      bySequence = new Map();
      byEpoch.set(cursor.epoch, bySequence);
    }
    if (!bySequence.has(cursor.seq)) bySequence.set(cursor.seq, index);
  }
  return { items, byMessage, byEpoch };
}

/**
 * A projected row can stand for a source message, and one source can draw several rows.
 * Index both directions so a window always enters at the first row of a message.
 */
export function indexHistoryWindowRows(
  source: ReturnType<typeof indexHistoryWindowSource>,
  items: StreamItem[],
) {
  const byId = new Map<string, number>();
  const byMessage = new Map<string, number>();
  const bySource = new Map<number, number>();
  const sourcePositions: (number | undefined)[] = [];
  for (const [index, row] of items.entries()) {
    const messageId = getStreamItemMessageId(row);
    const summary = getResultVisibilitySummary(row) ?? row;
    const cursor = row.timelineCursor;
    const position =
      source.byMessage.get(summary.kind === "turn_summary" ? summary.hostId : messageId) ??
      (cursor && source.byEpoch.get(cursor.epoch)?.get(cursor.seq));
    byId.set(row.id, index);
    if (!byMessage.has(messageId)) byMessage.set(messageId, index);
    if (position !== undefined && !bySource.has(position)) bySource.set(position, index);
    sourcePositions.push(position);
  }
  return { items, byId, byMessage, bySource, sourcePositions };
}

export function resolveHistoryWindowStart({
  source,
  rows,
  replacements,
  boundary,
}: {
  source: ReturnType<typeof indexHistoryWindowSource>;
  rows: ReturnType<typeof indexHistoryWindowRows>;
  replacements?: ReadingRowReplacements;
  boundary: number;
}): number {
  if (rows.items.length === 0) return 0;
  const findRow = (position: number) => {
    const direct = rows.bySource.get(position);
    if (direct !== undefined) return direct;
    const item = source.items[position]!;
    const id = replacements?.get(item.id);
    if (!id) return undefined;
    const replacementIndex = rows.byId.get(id);
    if (replacementIndex === undefined) return undefined;
    const replacementSource = rows.sourcePositions[replacementIndex];
    return replacementSource === undefined
      ? replacementIndex
      : (rows.bySource.get(replacementSource) ?? replacementIndex);
  };
  // Plugins may remove a row without a replacement. Continue at the next surviving
  // message, or use the closest earlier one if the boundary was at the end.
  for (let position = boundary; position < source.items.length; position++) {
    const index = findRow(position);
    if (index !== undefined) return index;
  }
  for (let position = boundary - 1; position >= 0; position--) {
    const index = findRow(position);
    if (index !== undefined) return index;
  }
  return 0;
}

function resolveFindWindowStart(input: {
  source: ReturnType<typeof indexHistoryWindowSource>;
  displayedRows: ReturnType<typeof indexHistoryWindowRows>;
  boundary: number | null | undefined;
  persistentRow: StreamItem | undefined;
  persistentStart: number;
  find: HistoryProjection & { messageId: string };
}): number {
  const { source, displayedRows, boundary, persistentRow, persistentStart, find } = input;
  if (boundary === null) return 0;
  const projectedStart =
    boundary === undefined
      ? persistentStart
      : resolveHistoryWindowStart({
          source,
          rows: displayedRows,
          replacements: find.replacements,
          boundary,
        });
  return Math.min(
    projectedStart,
    (persistentRow && displayedRows.byId.get(persistentRow.id)) ?? Infinity,
    displayedRows.byMessage.get(find.messageId) ?? Infinity,
  );
}

function resolveSourceBoundary({
  saved,
  source,
  rows,
  recentStart,
  revealedMessageId,
}: {
  saved: WindowBoundary | undefined;
  source: ReturnType<typeof indexHistoryWindowSource>;
  rows: ReturnType<typeof indexHistoryWindowRows>;
  recentStart: number;
  revealedMessageId: string | undefined;
}): number | null | undefined {
  if (saved?.messageId === null) return null;
  const savedPosition = saved && source.byMessage.get(saved.messageId);
  const boundary = savedPosition ?? (recentStart === 0 ? null : rows.sourcePositions[recentStart]);
  if (boundary == null || revealedMessageId === undefined) return boundary;
  const revealedPosition = source.byMessage.get(revealedMessageId);
  if (revealedPosition === undefined || revealedPosition >= boundary) return boundary;
  // Keep the selected source as the cut even when its only permanent row is a
  // replacement. Starting at that replacement's source would lose the hit on reproject.
  return revealedPosition;
}

export function useStreamHistoryWindow(input: {
  items: StreamItem[];
  loadRemoteOlder: () => boolean | Promise<boolean>;
  sourceItems?: StreamItem[];
  scope?: object;
  replacements?: ReadingRowReplacements;
  find?: HistoryProjection & { messageId: string };
}) {
  const { items, sourceItems = items, scope, replacements, find, loadRemoteOlder } = input;
  const source = useMemo(() => indexHistoryWindowSource(sourceItems), [sourceItems]);
  const rows = useMemo(() => indexHistoryWindowRows(source, items), [source, items]);
  const displayedItems = find?.items ?? items;
  const displayedRows = useMemo(
    () => (displayedItems === items ? rows : indexHistoryWindowRows(source, displayedItems)),
    [displayedItems, items, rows, source],
  );
  const recentStart = useMemo(
    () => findMountedWindowStart({ items, minMountedCount: getMountedRecentStreamItems() }),
    [items],
  );
  const [window, setWindow] = useState<WindowBoundary>();
  const saved = window?.scope === scope ? window : undefined;
  const boundary = resolveSourceBoundary({
    saved,
    source,
    rows,
    recentStart,
    revealedMessageId: find?.messageId,
  });
  const messageId = boundary == null ? null : getStreamItemMessageId(source.items[boundary]!);
  let persistentStart = recentStart;
  if (boundary === null) persistentStart = 0;
  else if (boundary !== undefined)
    persistentStart = resolveHistoryWindowStart({ source, rows, replacements, boundary });
  let start = persistentStart;
  if (find && displayedRows !== rows) {
    start = resolveFindWindowStart({
      source,
      displayedRows,
      boundary,
      persistentRow: items[persistentStart],
      persistentStart,
      find,
    });
  }

  useLayoutEffect(() => {
    if (items.length > 0 && boundary !== undefined && messageId !== saved?.messageId) {
      setWindow({ scope, messageId });
    }
  }, [boundary, items.length, messageId, saved, scope]);

  const revealLoadedHistory = useCallback(
    (targetMessageId?: string): boolean => {
      if (persistentStart === 0) return false;
      const targetRow =
        targetMessageId === undefined ? undefined : rows.byMessage.get(targetMessageId);
      if (
        targetMessageId !== undefined &&
        (targetRow === undefined || targetRow >= persistentStart)
      )
        return false;
      const nextStart = findMountedWindowStart({
        items: items.slice(0, targetRow === undefined ? persistentStart : targetRow + 1),
        minMountedCount: targetRow === undefined ? getMountedRecentStreamItems() : 1,
      });
      const position = rows.sourcePositions[nextStart];
      if (position === undefined) return false;
      setWindow({ scope, messageId: getStreamItemMessageId(source.items[position]!) });
      return true;
    },
    [items, persistentStart, rows, scope, source],
  );
  const loadOlder = useCallback(async (): Promise<boolean> => {
    return revealLoadedHistory() || (await loadRemoteOlder());
  }, [loadRemoteOlder, revealLoadedHistory]);

  return {
    start,
    persistentStart,
    hasLocalHistory: persistentStart > 0,
    revealLoadedHistory,
    loadOlder,
  };
}

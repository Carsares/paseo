import type { FindUserMessageExpansion } from "@/components/user-message/quote-expansion-context";
import type { ChatFindOperations } from "./model";
import type { ChatFindProps } from "./types";
import { findMessageRows, findRenderedMatches } from "./ranges.web";

interface ViewportInput {
  getBindings(): Pick<ChatFindProps, "viewportRef" | "revealLoadedMessage" | "visibleMessageIds">;
  getRoot(): HTMLElement | null;
  highlightName: string;
  setUserMessageExpansion?(value: FindUserMessageExpansion | null): void;
  setSourceOriginalRowId?(rowId: string | null): void;
}

const originalSelector = '[data-find-source-original="true"]';

function findRowMatches(row: HTMLElement, query: string): Range[] {
  const all = findRenderedMatches(row, query);
  const body = all.filter(
    (range) => !range.startContainer.parentElement?.closest(originalSelector),
  );
  return body.length ? body : all;
}

function rowOf(range: Range): HTMLElement | null {
  return range.startContainer.parentElement?.closest<HTMLElement>("[data-history-row-id]") ?? null;
}

function isClipped(range: Range, container: HTMLElement, hasLineClamp = false): boolean {
  const rects = Array.from(range.getClientRects());
  const { bottom } = container.getBoundingClientRect();
  // A line clamp can paint an ellipsis over the last preview line while the
  // range still reports a rectangle inside the quote.
  const ellipsisLineHeight =
    hasLineClamp && container.scrollHeight > container.clientHeight
      ? Number.parseFloat(getComputedStyle(container).lineHeight) || 0
      : 0;
  return rects.length === 0 || rects.some((rect) => rect.bottom > bottom - ellipsisLineHeight + 1);
}

function findUserMessageExpansion(range: Range): FindUserMessageExpansion | null {
  const rowId = rowOf(range)?.dataset.historyRowId;
  if (!rowId) return null;
  const element = range.startContainer.parentElement;
  const endElement = range.endContainer.parentElement;
  const quote = element?.closest<HTMLElement>("[data-find-quote-clipped]");
  const preview = element?.closest<HTMLElement>("[data-find-message-clipped]");
  const endQuote = endElement?.closest<HTMLElement>("[data-find-quote-clipped]");
  const clippedQuote = [quote, endQuote].find(
    (candidate) => candidate && isClipped(range, candidate, true),
  );
  if (clippedQuote) {
    return { rowId, quoteIndex: Number(clippedQuote.dataset.findQuoteClipped) };
  }
  return preview && isClipped(range, preview) ? { rowId, quoteIndex: null } : null;
}

export function createFindViewport({
  getBindings,
  getRoot,
  highlightName,
  setUserMessageExpansion,
  setSourceOriginalRowId,
}: ViewportInput): Pick<ChatFindOperations, "reveal" | "clear"> {
  return {
    clear() {
      CSS.highlights.delete(highlightName);
      setUserMessageExpansion?.(null);
      setSourceOriginalRowId?.(null);
    },
    // The source message owns navigation; the rendered occurrence owns its position.
    reveal(messageId, query, occurrence, signal) {
      return new Promise((resolve, reject) => {
        let frame = 0;
        let started = false;
        let requestedExpansion = false;
        let requestedOriginal = false;
        // A different occurrence may live in a different quote in the same message.
        setUserMessageExpansion?.(null);
        setSourceOriginalRowId?.(null);
        const deadline = performance.now() + 5000;
        const cleanup = () => {
          cancelAnimationFrame(frame);
          signal.removeEventListener("abort", cancelled);
        };
        const cancelled = () => {
          cleanup();
          reject(new Error("Search cancelled"));
        };
        const revealOriginal = (rows: HTMLElement[]): boolean => {
          if (requestedOriginal || !setSourceOriginalRowId) return false;
          const row = rows.find((candidate) => candidate.querySelector(originalSelector));
          const rowId = row?.dataset.historyRowId;
          if (!rowId) return false;
          requestedOriginal = true;
          setSourceOriginalRowId(rowId);
          return true;
        };
        const poll = () => {
          if (signal.aborted) {
            cancelled();
            return;
          }
          if (performance.now() >= deadline) {
            cleanup();
            reject(new Error("Could not reveal this match; retry"));
            return;
          }
          const current = getBindings();
          if (!current.visibleMessageIds.has(messageId)) {
            current.revealLoadedMessage(messageId);
            frame = requestAnimationFrame(poll);
            return;
          }
          if (!started) {
            current.viewportRef.current?.scrollToMessage?.(messageId);
            started = true;
          }
          const rows = findMessageRows(getRoot(), messageId);
          if (!rows.some((row) => row.getBoundingClientRect().height)) {
            frame = requestAnimationFrame(poll);
            return;
          }
          if (rows.some((row) => row.querySelector('[aria-busy="true"]'))) {
            frame = requestAnimationFrame(poll);
            return;
          }
          const ranges = rows.flatMap((row) => findRowMatches(row, query));
          const index =
            occurrence < 0 ? ranges.length - 1 : Math.min(occurrence, ranges.length - 1);
          const range = ranges[index];
          if (!range && revealOriginal(rows)) {
            frame = requestAnimationFrame(poll);
            return;
          }
          const expansion = range && setUserMessageExpansion && findUserMessageExpansion(range);
          if (expansion) {
            if (!requestedExpansion) {
              requestedExpansion = true;
              setUserMessageExpansion(expansion);
            }
            frame = requestAnimationFrame(poll);
            return;
          }
          cleanup();
          if (!range) {
            setSourceOriginalRowId?.(null);
            resolve({ occurrence: 0, count: 0 });
            return;
          }
          // The settle loop re-resolves the range every frame because scrolling
          // invalidates it. Re-counting the whole message would let a row mounting or
          // unmounting mid-scroll shift which occurrence a fixed index names, so the
          // occurrence is pinned to its own row for the rest of this reveal.
          const row = rowOf(range);
          const indexInRow = ranges
            .slice(0, index)
            .filter((earlier) => rowOf(earlier) === row).length;
          current.viewportRef.current?.scrollToMessage?.(messageId, {
            signal,
            targetTop() {
              const selected = row ? findRowMatches(row, query)[indexInRow] : undefined;
              if (!selected) return null;
              CSS.highlights.set(highlightName, new Highlight(selected));
              const widget = getRoot()?.querySelector<HTMLElement>(
                '[data-chat-find-widget="true"]',
              );
              const clearance = widget ? widget.getBoundingClientRect().height + 8 : 0;
              return selected.getBoundingClientRect().top - clearance;
            },
          });
          CSS.highlights.set(highlightName, new Highlight(range));
          resolve({ occurrence: index, count: ranges.length });
        };
        signal.addEventListener("abort", cancelled, { once: true });
        frame = requestAnimationFrame(poll);
      });
    },
  };
}

import { useState, useSyncExternalStore } from "react";

/**
 * Whether the reader is at the end of the timeline. The viewport writes it and only the
 * scroll-to-bottom button reads it, so detaching from the end (a scroll, or a disclosure
 * that opens below its trigger) re-renders the button and not the timeline.
 */
export interface NearBottom {
  set: (value: boolean) => void;
  subscribe: (listener: () => void) => () => void;
  get: () => boolean;
  preserveReadingOnLayout: () => void;
  confirmReadingIntent: () => void;
}

export function createNearBottom(): NearBottom {
  let atEnd = true;
  let preserveReading = false;
  const listeners = new Set<() => void>();
  const get = () => atEnd && !preserveReading;
  function notifyIfChanged(previous: boolean) {
    if (previous === get()) return;
    for (const listener of listeners) listener();
  }
  return {
    set: (next) => {
      const previous = get();
      atEnd = next;
      notifyIfChanged(previous);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get,
    preserveReadingOnLayout: () => {
      // A shorter history can hit the scroll limit even when the reader didn't go to the end.
      if (!atEnd) preserveReading = true;
    },
    confirmReadingIntent: () => {
      const previous = get();
      preserveReading = false;
      notifyIfChanged(previous);
    },
  };
}

/** One per viewed agent; a newly viewed agent starts at the end. */
export function useNearBottom(agentId: string): NearBottom {
  const [owner, setOwner] = useState(() => ({ agentId, nearBottom: createNearBottom() }));
  if (owner.agentId === agentId) return owner.nearBottom;
  const next = { agentId, nearBottom: createNearBottom() };
  setOwner(next);
  return next.nearBottom;
}

export function useIsNearBottom(nearBottom: NearBottom): boolean {
  return useSyncExternalStore(nearBottom.subscribe, nearBottom.get, nearBottom.get);
}

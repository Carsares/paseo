import type { AgentTimelineSearchPayload } from "@getpaseo/client/internal/daemon-client";
import type { StreamItem } from "@/types/stream";
import { createMarkdownParser } from "@/utils/markdown-parser";
import { getAgentMessage, getMergedAssistantFragmentSeqs } from "../agent-interactions";
import { splitSourceReport } from "../reply-quote";

const markdown = createMarkdownParser({ linkify: false });
const EMPTY_EXCLUDED_SEQS: ReadonlySet<number> = new Set();

function searchPattern(query: string): RegExp {
  return new RegExp(
    query
      .trim()
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+"),
    "giu",
  );
}

function countMarkdownMatches(text: string, pattern: RegExp): number {
  let visibleCount = 0;
  // Like the host search, count each rendered block separately.
  for (const token of markdown.parse(text.replace(/\r/g, ""), {})) {
    if (token.type === "inline") {
      const visible = (token.children ?? [])
        .map((child) => {
          if (child.type === "text" || child.type === "code_inline") return child.content;
          if (child.type === "softbreak" || child.type === "hardbreak") return "\n";
          return "";
        })
        .join("");
      visibleCount += [...visible.matchAll(pattern)].length;
    } else if (token.type === "fence" || token.type === "code_block") {
      visibleCount += [...token.content.matchAll(pattern)].length;
    }
  }
  return visibleCount;
}

/**
 * A message the host says contains the query. `count` is the host's estimate of its
 * occurrences until a reveal replaces it with the rendered count, so the whole-chat
 * position the widget shows is exact for every message that has been on screen. The
 * wire field is optional; the search boundary fills it in, so the interior trusts it.
 */
type Location = Omit<AgentTimelineSearchPayload["locations"][number], "count"> & {
  count: number;
};
interface Target {
  id: string;
  seq: number;
  before: number;
}

function mergedAssistantTarget(
  item: StreamItem,
  location: Location,
  exact: boolean,
): Target | null {
  if (location.role !== "assistant") return null;
  const fragments = getMergedAssistantFragmentSeqs(item);
  if (!fragments?.length) return null;
  const first = fragments[0]!;
  const last = fragments.at(-1)!;
  const matches = exact
    ? fragments.includes(location.seq)
    : first <= location.seq && location.seq <= last;
  return matches ? { id: item.id, seq: last, before: first - 1 } : null;
}

/**
 * Why a search stopped, so the widget can say something true. `connection` is the
 * host call itself failing, `historyChanged` is the timeline moving under a result
 * set, and `reveal` is a located match that never made it onto the screen.
 */
export type ChatFindFailure = "connection" | "historyChanged" | "reveal";

class ChatFindFailureError extends Error {
  constructor(
    readonly failure: ChatFindFailure,
    options?: { cause: unknown },
  ) {
    super(`Chat find failed: ${failure}`, options);
  }
}

function tagged<T>(failure: ChatFindFailure, operation: Promise<T>): Promise<T> {
  return operation.catch((cause: unknown) => {
    throw cause instanceof ChatFindFailureError
      ? cause
      : new ChatFindFailureError(failure, { cause });
  });
}

interface Snapshot {
  open: boolean;
  query: string;
  phase: "idle" | "searching" | "loading" | "ready" | "error";
  selectedItemId: string | null;
  /** Position across the whole chat: the search scope, not the selected message. */
  occurrence: number;
  count: number;
  failure: ChatFindFailure | null;
}
export interface ChatFindOperations {
  search(query: string, cursor?: number): Promise<AgentTimelineSearchPayload>;
  load(epoch: string, seq: number): Promise<unknown>;
  reveal(
    messageId: string,
    query: string,
    occurrence: number,
    signal: AbortSignal,
  ): Promise<{ occurrence: number; count: number }>;
  clear(): void;
}

export class ChatFindModel {
  private state: Snapshot = {
    open: false,
    query: "",
    phase: "idle",
    selectedItemId: null,
    occurrence: 0,
    count: 0,
    failure: null,
  };
  private listeners = new Set<() => void>();
  private historyListeners = new Set<() => void>();
  private items: StreamItem[] = [];
  private includeAgentSourceBodies = false;
  private excludedSeqs: ReadonlySet<number> = new Set();
  private epoch: string | null = null;
  private resultEpoch: string | null = null;
  private locations: Location[] = [];
  private resolved = new Map<Location, Target>();
  private current = -1;
  private inMessage = { occurrence: 0, count: 0 };
  private abort = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(private operations: ChatFindOperations) {}
  readonly getSnapshot = () => this.state;
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(change: Partial<Snapshot>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }
  private cancel() {
    this.abort.abort();
    this.abort = new AbortController();
    clearTimeout(this.timer);
    this.operations.clear();
  }
  readonly open = () => {
    if (this.state.open) return;
    this.publish({ open: true });
    if (this.state.query) this.setQuery(this.state.query);
  };
  readonly close = () => {
    this.cancel();
    this.publish({ open: false, phase: "idle", selectedItemId: null, count: 0, failure: null });
  };
  readonly setQuery = (query: string) => {
    this.cancel();
    this.locations = [];
    this.resultEpoch = null;
    this.resolved.clear();
    this.current = -1;
    this.inMessage = { occurrence: 0, count: 0 };
    this.publish({
      query,
      phase: query.trim() ? "searching" : "idle",
      selectedItemId: null,
      occurrence: 0,
      count: 0,
      failure: null,
    });
    if (!query.trim()) return;
    const signal = this.abort.signal;
    this.timer = setTimeout(() => {
      void this.search(signal);
    }, 120);
  };
  readonly retry = () => this.setQuery(this.state.query);
  private fail(error: unknown, signal: AbortSignal) {
    if (signal.aborted) return;
    this.cancel();
    this.publish({
      phase: "error",
      selectedItemId: null,
      // Every operation call site is tagged, so an untagged failure is a bug here
      // rather than a known outcome; `connection` is the least misleading thing to
      // say about one, and its copy already asks the reader to check and retry.
      failure: error instanceof ChatFindFailureError ? error.failure : "connection",
    });
  }
  private async search(signal: AbortSignal) {
    try {
      let cursor: number | undefined;
      let agentInteractionsHidden = false;
      do {
        const result = await tagged("connection", this.operations.search(this.state.query, cursor));
        if (signal.aborted) return;
        const historyChanged = this.epoch !== null && result.epoch !== this.epoch;
        const searchChanged = this.resultEpoch !== null && result.epoch !== this.resultEpoch;
        if (historyChanged || searchChanged) throw new ChatFindFailureError("historyChanged");
        this.resultEpoch = result.epoch;
        agentInteractionsHidden = result.agentInteractionsHidden === true;
        this.locations.push(
          ...result.locations.map((location) => ({
            seq: location.seq,
            role: location.role,
            // COMPAT(timelineSearchCount): hosts before v0.9.0 send no count; remove after 2027-09-22.
            count: location.count ?? 1,
          })),
        );
        cursor = result.nextCursor ?? undefined;
      } while (cursor !== undefined);
      // COMPAT(timelineSearchInteractionProjection): added in v0.16.0, remove the loaded-row fallback after 2027-05-20.
      if (!agentInteractionsHidden) this.addLoadedMergedMatches();
      if (this.includeAgentSourceBodies) this.addLoadedAgentSourceMatches();
      if (this.excludedSeqs.size > 0) {
        this.locations = this.locations.filter((location) => !this.excludedSeqs.has(location.seq));
      }
      await this.navigate(0, 1, signal);
    } catch (error) {
      this.fail(error, signal);
    }
  }
  updateHistory(
    epoch: string | null,
    items: StreamItem[],
    includeAgentSourceBodies = false,
    excludedSeqs?: ReadonlySet<number>,
  ) {
    if (
      this.resultEpoch !== null &&
      epoch !== null &&
      epoch !== this.resultEpoch &&
      this.state.open
    ) {
      this.fail(new ChatFindFailureError("historyChanged"), this.abort.signal);
    }
    this.epoch = epoch;
    this.items = items;
    this.includeAgentSourceBodies = includeAgentSourceBodies;
    this.excludedSeqs = excludedSeqs ?? EMPTY_EXCLUDED_SEQS;
    this.historyListeners.forEach((listener) => listener());
  }
  private addLoadedMergedMatches() {
    const query = this.state.query.trim();
    if (!query) return;
    const pattern = searchPattern(query);
    const assistantSeqs = new Set(
      this.locations.filter((location) => location.role === "assistant").map(({ seq }) => seq),
    );
    for (const item of this.items) {
      if (item.kind !== "assistant_message" || item.timelineCursor?.epoch !== this.resultEpoch) {
        continue;
      }
      const fragments = getMergedAssistantFragmentSeqs(item);
      // A host hit already reveals the entire merged message, including any joined matches.
      if (!fragments || fragments.length < 2 || fragments.some((seq) => assistantSeqs.has(seq))) {
        continue;
      }
      // Keep raw matches discoverable without counting the same hit in both forms.
      const count = Math.max(
        countMarkdownMatches(item.text, pattern),
        [...item.text.matchAll(pattern)].length,
      );
      if (!count) continue;
      const seq = fragments[0]!;
      assistantSeqs.add(seq);
      this.locations.push({ seq, role: "assistant", count });
    }
    this.locations.sort((a, b) => a.seq - b.seq);
  }
  private addLoadedAgentSourceMatches() {
    const pattern = searchPattern(this.state.query);
    const userSeqs = new Set(
      this.locations.filter((location) => location.role === "user").map(({ seq }) => seq),
    );
    for (const item of this.items) {
      const cursor = item.timelineCursor;
      if (!cursor || cursor.epoch !== this.resultEpoch || userSeqs.has(cursor.seq)) continue;
      const source = getAgentMessage(item);
      if (!source) continue;
      const report = splitSourceReport(source.text);
      const count =
        countMarkdownMatches(report?.body ?? source.text, pattern) ||
        (report ? [...report.original.matchAll(pattern)].length : 0);
      if (!count) continue;
      userSeqs.add(cursor.seq);
      this.locations.push({ seq: cursor.seq, role: "user", count });
    }
    this.locations.sort((a, b) => a.seq - b.seq);
  }
  private target(location: Location, exact: boolean): Target | null {
    let before = 0;
    for (const item of this.items) {
      if (item.timelineCursor?.epoch !== this.resultEpoch) continue;
      const merged = mergedAssistantTarget(item, location, exact);
      if (merged) return merged;
      const seq = item.timelineCursor.seq;
      if (seq < location.seq) {
        before = Math.max(before, seq);
        continue;
      }
      if (
        this.includeAgentSourceBodies &&
        seq === location.seq &&
        location.role === "user" &&
        getAgentMessage(item)
      ) {
        return { id: item.id, seq, before: seq - 1 };
      }
      const sameRole = item.kind === `${location.role}_message`;
      if (sameRole && (!exact || seq === location.seq)) return { id: item.id, seq, before };
      // A prompt is a hard boundary; never resolve an assistant hit in a later response.
      if (item.kind === "user_message") return null;
    }
    return null;
  }
  private waitForTarget(location: Location, signal: AbortSignal): Promise<Target | null> {
    return new Promise((resolve, reject) => {
      const finish = (outcome?: { kind: "target"; target: Target } | { kind: "excluded" }) => {
        clearTimeout(timeout);
        this.historyListeners.delete(check);
        signal.removeEventListener("abort", cancelled);
        if (outcome?.kind === "target") resolve(outcome.target);
        else if (outcome?.kind === "excluded") resolve(null);
        else reject(new ChatFindFailureError("reveal"));
      };
      const check = () => {
        if (this.excludedSeqs.has(location.seq)) {
          finish({ kind: "excluded" });
          return;
        }
        const target = this.target(location, false);
        if (target) finish({ kind: "target", target });
      };
      const cancelled = () => finish();
      const timeout = setTimeout(() => finish(), 5000);
      this.historyListeners.add(check);
      signal.addEventListener("abort", cancelled, { once: true });
      if (signal.aborted) cancelled();
      else check();
    });
  }
  private async resolveLocationTarget(
    location: Location,
    epoch: string,
    signal: AbortSignal,
  ): Promise<Target | null> {
    if (this.excludedSeqs.has(location.seq)) return null;
    const cached = this.resolved.get(location);
    const cachedItem =
      cached &&
      this.items.find((item) => item.id === cached.id && item.timelineCursor?.epoch === epoch);
    const stillLoaded =
      cached && cachedItem
        ? (mergedAssistantTarget(cachedItem, location, false) ??
          (cachedItem.timelineCursor?.seq === cached.seq ? cached : null))
        : null;
    const loaded = stillLoaded ?? this.target(location, true);
    if (loaded) return loaded;
    await tagged("connection", this.operations.load(epoch, location.seq));
    if (signal.aborted) return null;
    return this.waitForTarget(location, signal);
  }
  private async navigate(index: number, direction: 1 | -1, signal: AbortSignal) {
    const epoch = this.resultEpoch;
    if (epoch === null) return;
    this.publish({ phase: "loading", failure: null });
    let remaining = this.locations.length;
    while (remaining-- > 0 && this.locations.length) {
      index = (index + this.locations.length) % this.locations.length;
      const location = this.locations[index]!;
      const target = await this.resolveLocationTarget(location, epoch, signal);
      if (signal.aborted) return;
      if (!target) {
        this.locations.splice(index, 1);
        if (direction === -1) index--;
        continue;
      }
      if (signal.aborted) return;
      this.resolved.set(location, target);
      // Multiple source hits may belong to the same displayed message. Resolve that
      // here, using loaded client rows, without changing the timeline's data model.
      this.locations = this.locations.filter(
        (candidate) =>
          candidate === location ||
          candidate.role !== location.role ||
          candidate.seq <= target.before ||
          candidate.seq > target.seq,
      );
      index = this.locations.indexOf(location);
      this.publish({ selectedItemId: target.id });
      const result = await tagged(
        "reveal",
        this.operations.reveal(target.id, this.state.query, direction === 1 ? 0 : -1, signal),
      );
      if (signal.aborted) return;
      if (result.count) {
        this.current = index;
        this.publish({ phase: "ready", ...this.position(location, result) });
        return;
      }
      this.locations.splice(index, 1);
      if (direction === -1) index--;
    }
    this.operations.clear();
    this.publish({ phase: "ready", selectedItemId: null, count: 0, occurrence: 0 });
  }
  private position(location: Location, revealed: { occurrence: number; count: number }) {
    this.inMessage = revealed;
    location.count = revealed.count;
    let before = 0;
    let total = 0;
    for (const candidate of this.locations) {
      if (candidate === location) before = total;
      total += candidate.count;
    }
    return { occurrence: before + revealed.occurrence, count: total };
  }
  private async move(direction: 1 | -1) {
    if (this.state.phase !== "ready" || !this.state.count) return;
    this.cancel();
    const signal = this.abort.signal;
    try {
      const occurrence = this.inMessage.occurrence + direction;
      if (occurrence >= 0 && occurrence < this.inMessage.count && this.state.selectedItemId) {
        this.publish({ phase: "loading" });
        const result = await tagged(
          "reveal",
          this.operations.reveal(this.state.selectedItemId, this.state.query, occurrence, signal),
        );
        if (signal.aborted) return;
        if (result.count) {
          this.publish({ phase: "ready", ...this.position(this.locations[this.current]!, result) });
          return;
        }
      }
      await this.navigate(this.current + direction, direction, signal);
    } catch (error) {
      this.fail(error, signal);
    }
  }
  readonly next = () => {
    void this.move(1);
  };
  readonly previous = () => {
    void this.move(-1);
  };
}

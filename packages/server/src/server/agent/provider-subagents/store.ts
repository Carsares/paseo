import type { AgentProvider, AgentTimelineItem } from "../agent-sdk-types.js";
import { limitAgentTimelineItemContent } from "../agent-timeline-content.js";
import { redactMentionGrantTextChunk } from "../mention-grant-store.js";
import { continuesAssistantMessage } from "../timeline-projection.js";
import { InMemoryAgentTimelineStore } from "../agent-timeline-store.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../agent-timeline-store-types.js";

export type ProviderSubagentStatus = "running" | "completed" | "failed" | "canceled";

export interface ProviderSubagentDescriptor {
  id: string;
  parentAgentId: string;
  /** Direct provider-subagent parent. Null identifies a child of the managed agent. */
  parentSubagentId: string | null;
  provider: AgentProvider;
  title: string | null;
  description: string | null;
  status: ProviderSubagentStatus;
  createdAt: string;
  updatedAt: string;
  toolCallId: string | null;
  cwd: string | null;
  subtitle: string | null;
}

export type ProviderSubagentInputEvent =
  | {
      type: "upsert";
      id: string;
      title?: string | null;
      description?: string | null;
      /**
       * Omit to keep the stored status. A presentation-only upsert says nothing about whether the
       * child is still running, and must not revert a finished one.
       */
      status?: ProviderSubagentStatus;
      toolCallId?: string | null;
      cwd?: string | null;
      subtitle?: string | null;
      parentSubagentId?: string | null;
      timestamp?: string;
    }
  | {
      type: "timeline";
      id: string;
      item: AgentTimelineItem;
      timestamp?: string;
    }
  | { type: "remove"; id: string };

export type ProviderSubagentStoreEvent =
  | { type: "upsert"; subagent: ProviderSubagentDescriptor }
  | {
      type: "timeline";
      parentAgentId: string;
      subagentId: string;
      provider: AgentProvider;
      row: AgentTimelineRow;
      epoch: string;
    }
  | { type: "remove"; parentAgentId: string; subagentId: string };

function storeKey(parentAgentId: string, subagentId: string): string {
  return `${parentAgentId}\0${subagentId}`;
}

/**
 * Sticky upsert semantics for a descriptor field: an omitted value preserves what is stored, an
 * explicit `null` clears it. Providers observe these fields incrementally, so a partial upsert
 * must never blank fields it says nothing about.
 */
function stickyField<T>(next: T | undefined, previous: T | null | undefined): T | null {
  return next === undefined ? (previous ?? null) : next;
}

type TimelineInput = Extract<ProviderSubagentInputEvent, { type: "timeline" }>;
type TextItem = Extract<AgentTimelineItem, { type: "assistant_message" | "reasoning" }>;
type PendingText = TimelineInput & { item: TextItem };

export class ProviderSubagentStore {
  private readonly descriptors = new Map<string, ProviderSubagentDescriptor>();
  private readonly timelines = new InMemoryAgentTimelineStore();
  private readonly pendingText = new Map<string, PendingText>();

  apply(
    parentAgentId: string,
    provider: AgentProvider,
    event: ProviderSubagentInputEvent,
  ): ProviderSubagentStoreEvent[] {
    const key = storeKey(parentAgentId, event.id);
    if (event.type === "remove") {
      this.descriptors.delete(key);
      this.timelines.delete(key);
      this.pendingText.delete(key);
      return [{ type: "remove", parentAgentId, subagentId: event.id }];
    }

    const updates: ProviderSubagentStoreEvent[] = [];
    const append = (input: TimelineInput) => {
      const row = this.timelines.append(key, limitAgentTimelineItemContent(input.item), {
        timestamp: input.timestamp,
      });
      updates.push({
        type: "timeline",
        parentAgentId,
        subagentId: input.id,
        provider,
        row,
        epoch: this.timelines.getEpoch(key),
      });
    };
    if (!this.timelines.has(key)) {
      this.timelines.initialize(key);
    }
    if (event.type === "timeline") {
      for (const input of this.projectTimelineInput(key, event)) append(input);
      return updates;
    }
    const pending = this.pendingText.get(key);
    if (pending && event.status && event.status !== "running") {
      this.pendingText.delete(key);
      append(pending);
    }

    const previous = this.descriptors.get(key);
    const timestamp = event.timestamp ?? new Date().toISOString();
    const subagent: ProviderSubagentDescriptor = {
      id: event.id,
      parentAgentId,
      provider,
      title: stickyField(event.title, previous?.title),
      description: stickyField(event.description, previous?.description),
      status: event.status ?? previous?.status ?? "running",
      createdAt: previous?.createdAt ?? timestamp,
      updatedAt: timestamp,
      toolCallId: stickyField(event.toolCallId, previous?.toolCallId),
      cwd: stickyField(event.cwd, previous?.cwd),
      subtitle: stickyField(event.subtitle, previous?.subtitle),
      parentSubagentId: stickyField(event.parentSubagentId, previous?.parentSubagentId),
    };
    this.descriptors.set(key, subagent);
    updates.push({ type: "upsert", subagent });
    return updates;
  }

  private projectTimelineInput(key: string, event: TimelineInput): TimelineInput[] {
    const pending = this.pendingText.get(key);
    this.pendingText.delete(key);
    const { item } = event;
    if (item.type !== "assistant_message" && item.type !== "reasoning") {
      return pending ? [pending, event] : [event];
    }

    const continues =
      pending &&
      (continuesAssistantMessage(pending, event) ||
        (pending.item.type === "reasoning" && item.type === "reasoning"));
    const { text, pending: tail } = redactMentionGrantTextChunk(
      (continues ? pending.item.text : "") + item.text,
    );
    const descriptor = continues ? pending.item : item;
    if (tail) {
      this.pendingText.set(key, {
        ...(continues ? pending : event),
        item: { ...descriptor, text: tail },
      });
    }
    const outputs = pending && !continues ? [pending] : [];
    return text ? [...outputs, { ...event, item: { ...descriptor, text } }] : outputs;
  }

  list(parentAgentId: string): ProviderSubagentDescriptor[] {
    return [...this.descriptors.values()]
      .filter((subagent) => subagent.parentAgentId === parentAgentId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  listAll(): ProviderSubagentDescriptor[] {
    return [...this.descriptors.values()];
  }

  get(parentAgentId: string, subagentId: string): ProviderSubagentDescriptor | null {
    return this.descriptors.get(storeKey(parentAgentId, subagentId)) ?? null;
  }

  fetchTimeline(
    parentAgentId: string,
    subagentId: string,
    options?: AgentTimelineFetchOptions,
  ): AgentTimelineFetchResult {
    return this.timelines.fetch(storeKey(parentAgentId, subagentId), options);
  }

  deleteParent(parentAgentId: string): ProviderSubagentStoreEvent[] {
    const events: ProviderSubagentStoreEvent[] = [];
    for (const subagent of this.list(parentAgentId)) {
      const key = storeKey(parentAgentId, subagent.id);
      this.descriptors.delete(key);
      this.timelines.delete(key);
      this.pendingText.delete(key);
      events.push({ type: "remove", parentAgentId, subagentId: subagent.id });
    }
    return events;
  }
}

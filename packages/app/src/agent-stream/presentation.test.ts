import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { runPluginClientBundle, type PluginClientRuntime } from "@/plugins/evaluate";
import { transformTimelineItem, type TimelineItemTransform } from "@/plugins/timeline/model";
import type { InstalledPlugin } from "@/plugins/types";
import {
  applyStreamEvent,
  getStreamItemMessageId,
  hydrateStreamState,
  type StreamItem,
  type ToolCallItem,
  type UserMessageItem,
} from "@/types/stream";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { buildAgentStreamRenderModel } from "./model";
import { createStreamPresentation, keepsMainTimelineDetailVisible } from "./presentation";
import { createReadingAnchor } from "./reading-anchor";
import { getAgentSourceGroup, isSubagentReportStreamItem } from "./agent-interactions";
import { resolveHiddenReportTimelineTarget } from "./view";
import type { AgentMessage } from "@getpaseo/protocol/agent-message";
import { indexTimelineSubagents, resolveTimelineSubagentAction } from "./timeline-subagents";
import { createZenTurnObserver, getResultVisibilitySummary } from "./result-visibility/model";
import { layoutStream } from "./layout";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { resolveNativeReadingRestore } from "./strategy-native";
import {
  indexHistoryWindowRows,
  indexHistoryWindowSource,
  resolveHistoryWindowStart,
} from "./use-stream-history-window";

const runtime = {
  paseo: {},
  async rpc() {},
  openSettings() {},
  openSurface() {},
  openPanel() {},
  addHeaderButton() {
    return { update() {}, remove() {} };
  },
  addComposerPill() {
    return { update() {}, remove() {} };
  },
  addSelectionButton() {
    return { update() {}, remove() {} };
  },
} as unknown as PluginClientRuntime;

it("starts at the first projected row of the boundary message or its replacement", () => {
  const timestamp = new Date(0);
  const message = (id: string): StreamItem => ({
    kind: "assistant_message",
    id,
    timestamp,
    text: id,
  });
  const pluginRow = (id: string, sourceId: string): StreamItem => ({
    kind: "plugin",
    id,
    sourceId,
    sourceKind: "assistant_message",
    timestamp,
    pluginId: "test-plugin",
    pluginItemId: id,
    itemKind: "message",
    version: 1,
    data: {},
  });
  const prefix = message("prefix");
  const hit = message("hidden-hit");
  const answer = message("visible-answer");
  const tail = message("tail");
  const source = indexHistoryWindowSource([prefix, hit, answer, tail]);
  const first = pluginRow("answer-first", answer.id);
  const second = pluginRow("answer-second", answer.id);
  const replacements = new Map([[hit.id, second.id]]);
  const boundary = source.byMessage.get(hit.id)!;
  const firstHit = pluginRow("hit-first", hit.id);
  const secondHit = pluginRow("hit-second", hit.id);

  const projectedRows = [prefix, first, second, tail];
  const findRows = [prefix, firstHit, secondHit, first, second, tail];
  function boundaryRow(items: StreamItem[]) {
    const indexedRows = indexHistoryWindowRows(source, items);
    const start = resolveHistoryWindowStart({ source, rows: indexedRows, replacements, boundary });
    return items[start]?.id;
  }

  expect(boundaryRow(findRows)).toBe(firstHit.id);
  expect(boundaryRow(projectedRows)).toBe(first.id);
});

describe("Native reading position after a projected row disappears", () => {
  const scope = { agentId: "agent", epoch: "first", routeRequestKey: "entry" };
  const current = { ...scope, followingEnd: false, userScrolling: false, blocked: false };
  const timestamp = new Date(0);
  const oldRow: StreamItem = {
    kind: "assistant_message",
    id: "intermediate-row",
    text: "Working on it",
    timestamp,
  };
  const target: StreamItem = {
    kind: "user_message",
    id: "prompt-row",
    text: "Review the patch",
    timestamp,
  };
  const previous = {
    scope,
    anchor: { rowId: oldRow.id, messageId: oldRow.id, viewportOffset: -27.5 },
  };
  const input = {
    previous,
    current,
    rows: [target],
    replacements: new Map([[oldRow.id, target.id]]),
  };

  it("selects the replacement row and keeps the old viewport offset", () => {
    expect(resolveNativeReadingRestore(input)).toEqual({
      scope,
      sourceRowId: oldRow.id,
      anchor: { rowId: target.id, messageId: target.id, viewportOffset: -27.5 },
    });
  });

  it.each([
    ["following new messages", { followingEnd: true }],
    ["a gesture owns the viewport", { userScrolling: true }],
    ["the viewport cannot restore", { blocked: true }],
    ["the session changed", { agentId: "other-agent" }],
    ["the history epoch changed", { epoch: "second" }],
    ["an explicit route jump arrived", { routeRequestKey: "return" }],
  ])("leaves scrolling alone when %s", (_condition, state) => {
    expect(resolveNativeReadingRestore({ ...input, current: { ...current, ...state } })).toBeNull();
  });

  it("requires the old row to be absent and the mapped target to be in the list", () => {
    expect(resolveNativeReadingRestore({ ...input, rows: [oldRow, target] })).toBeNull();
    expect(resolveNativeReadingRestore({ ...input, rows: [] })).toBeNull();
    expect(resolveNativeReadingRestore({ ...input, replacements: undefined })).toBeNull();
  });
});

function installProbe(
  itemType: "user_message" | "assistant_message" | "tool_call" | "reasoning",
  condition = "true",
): InstalledPlugin {
  const clientBundle = `(function() {
    return { default: function(client) {
      client.addTimelineTransformer({
        id: "probe",
        query: { itemType: ${JSON.stringify(itemType)} },
        transform: function({ item, phase }) {
          if (!(${condition})) return undefined;
          return {
            items: [{
              type: "plugin",
              kind: "probe",
              version: 1,
              data: item.type === "tool_call"
                ? { callId: item.callId, name: item.name, status: item.status,
                    detail: item.detail, ...(item.metadata ? { metadata: item.metadata } : {}), error: item.error, phase: phase }
                : { text: item.text, phase: phase }
            }]
          };
        }
      });
      return function() {};
    } };
  })`;
  const evaluated = runPluginClientBundle("probe-plugin", clientBundle, runtime);
  return {
    ...evaluated,
    serverId: "host-1",
    clientBundle,
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
  };
}

function installedTransform(plugin: InstalledPlugin): TimelineItemTransform {
  return (input) => transformTimelineItem({ ...input, plugins: [plugin] });
}

function toolCall(callId: string, name: string): ToolCallItem {
  return {
    kind: "tool_call",
    id: `tool-${callId}`,
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
    payload: {
      source: "agent",
      data: {
        provider: "codex",
        callId,
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { callId }, output: { callId } },
      },
    },
  };
}

function pluginData(items: StreamItem[]): unknown[] {
  return items.flatMap((item) => (item.kind === "plugin" ? [item.data] : []));
}

const presentationOptions = {
  display: "collapseToolCalls" as const,
  expandedTurnHostIds: new Set<string>(),
  isTurnActive: true,
};

function streamHarness(transform?: TimelineItemTransform) {
  let state: { tail: StreamItem[]; head: StreamItem[] } = { tail: [], head: [] };
  const present = createStreamPresentation();
  return {
    send(event: AgentStreamEventPayload) {
      state = applyStreamEvent({ ...state, event, timestamp: new Date(1000) });
      return this.render();
    },
    render(nextTransform = transform) {
      return present({ ...presentationOptions, ...state, transform: nextTransform });
    },
    source: () => state,
  };
}

function assistant(text: string, messageId = "message-1"): AgentStreamEventPayload {
  return {
    type: "timeline",
    provider: "claude",
    item: { type: "assistant_message", messageId, text },
  };
}

function rows(result: { tail: StreamItem[]; head: StreamItem[] }): StreamItem[] {
  return [...result.tail, ...result.head];
}

describe("whole-message Markdown presentation", () => {
  it("keeps paragraphs, fences and quotes in one progressively updated row", () => {
    const present = createStreamPresentation();
    const text = "First paragraph.\n\nSecond paragraph.\n\n```ts\nconst n = 1;\n```\n\n> Quote";
    for (const length of [10, 30, text.length]) {
      const source = hydrateStreamState([
        { event: assistant(text.slice(0, length)), timestamp: new Date(1000) },
      ]);
      const result = present({
        ...presentationOptions,
        tail: [],
        head: source,
        transform: undefined,
      });
      expect(rows(result)).toEqual(source);
    }
  });
});

describe("stream presentation through installed plugins", () => {
  it("hides interactions before plugins and restores them in an explicit detail view", () => {
    const interaction = toolCall("dispatch", "Task");
    if (interaction.payload.source !== "agent") throw new Error("Expected agent tool");
    interaction.payload.data.provider = "claude";
    const first = {
      kind: "assistant_message" as const,
      id: "reply-first",
      messageId: "reply",
      turnId: "turn",
      text: "Before ",
      timestamp: new Date(1000),
      timelineCursor: { epoch: "epoch", seq: 1 },
    };
    const last = {
      ...first,
      id: "reply-last",
      text: "after",
      timestamp: new Date(2000),
      timelineCursor: { epoch: "epoch", seq: 3 },
    };
    const input = {
      ...presentationOptions,
      transform: installedTransform(installProbe("tool_call")),
      tail: [first, interaction, last],
      head: [],
    };
    const present = createStreamPresentation();
    const hidden = present(input);
    expect(hidden.sourceTail).toEqual([
      { ...first, text: "Before after", timelineCursor: last.timelineCursor },
    ]);
    expect(pluginData(hidden.tail)).toEqual([]);
    expect(hidden.hiddenItemIds.has(interaction.id)).toBe(true);
    expect(hidden.readingRowReplacements.get(interaction.id)).toBe("reply-first");

    const shown = present({ ...input, showAgentInteractions: true });
    expect(shown.sourceTail).toEqual([first, interaction, last]);
    expect(pluginData(shown.tail)).toMatchObject([{ name: "Task" }]);
    expect(shown.hiddenItemIds.size).toBe(0);
    const pluginRow = shown.tail.find((item) => item.kind === "plugin");
    expect(pluginRow).toBeDefined();

    const hiddenAgain = present(input);
    expect(hiddenAgain.readingRowReplacements.get(pluginRow!.id)).toBe("reply-first");
  });

  it("offers every source tool call to an installed transformer in Overview mode", () => {
    const calls = [toolCall("call-1", "bash"), toolCall("call-2", "read")];
    const rendered = createStreamPresentation()({
      ...presentationOptions,
      tail: calls,
      head: [],
      transform: installedTransform(installProbe("tool_call")),
    });
    expect(pluginData([...rendered.tail, ...rendered.head])).toMatchObject([
      { callId: "call-1", name: "bash", phase: "complete" },
      { callId: "call-2", name: "read", phase: "complete" },
    ]);
  });

  it.each([
    { type: "turn_completed", provider: "claude" },
    { type: "turn_canceled", provider: "claude", reason: "test cancellation" },
    { type: "turn_failed", provider: "claude", error: "test failure" },
  ] satisfies AgentStreamEventPayload[])(
    "streams accumulated assistant text with one identity through $type",
    (completion) => {
      const harness = streamHarness(installedTransform(installProbe("assistant_message")));
      const first = rows(harness.send(assistant("Header")));
      const fullText = "Header\n\n\n# Body\n\n```ts\nconst x = 1;\n\nconst y = 2;\n```\n";
      const live = rows(harness.send(assistant(fullText.slice("Header".length))));
      const completed = rows(harness.send(completion));

      expect(pluginData(first)).toEqual([{ text: "Header", phase: "streaming" }]);
      expect(pluginData(live)).toEqual([{ text: fullText, phase: "streaming" }]);
      expect(pluginData(completed)).toEqual([{ text: fullText, phase: "complete" }]);
      expect(live.map((item) => item.id)).toEqual(first.map((item) => item.id));
      expect(completed.map((item) => item.id)).toEqual(first.map((item) => item.id));
      expect(rows(harness.source())).toMatchObject([{ kind: "assistant_message", text: fullText }]);
    },
  );

  it("addresses a prompt a plugin replaced by the prompt's own id", () => {
    const harness = streamHarness(installedTransform(installProbe("user_message")));
    const rendered = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: { type: "user_message", messageId: "prompt-1", text: "Earlier prompt" },
      }),
    );
    const source = rows(harness.source());

    expect(source).toMatchObject([{ kind: "user_message", id: "prompt-1" }]);
    expect(rendered).toMatchObject([{ kind: "plugin", id: "probe-plugin/prompt-1/0" }]);
    // The chat outline jumps to the source id; the row it lands on is the plugin's.
    expect(rendered.map(getStreamItemMessageId)).toEqual(["prompt-1"]);
  });

  it("finishes one message before streaming a different message ID", () => {
    const harness = streamHarness(installedTransform(installProbe("assistant_message")));
    harness.send(assistant("First\n\nBody", "first"));
    const result = harness.send(assistant("Second", "second"));
    expect(pluginData(rows(result))).toEqual([
      { text: "First\n\nBody", phase: "complete" },
      { text: "Second", phase: "streaming" },
    ]);
    expect(new Set(rows(result).map((item) => item.id)).size).toBe(2);
  });

  it("lets a plugin claim the accumulated message after earlier text used native Markdown", () => {
    const harness = streamHarness();
    harness.send(assistant("Header\n\nBody"));
    const transform = installedTransform(
      installProbe("assistant_message", 'item.text.includes("Body")'),
    );
    expect(pluginData(rows(harness.render(transform)))).toEqual([
      { text: "Header\n\nBody", phase: "streaming" },
    ]);
    expect(rows(harness.render(transform))).toHaveLength(1);
    expect(rows(harness.render()).map((item) => item.kind)).toEqual(["assistant_message"]);
  });

  it("retains the complete message when streaming finishes", () => {
    const harness = streamHarness();
    harness.send(assistant("Intro\n\n![Image](image.png)"));
    const last = harness.send(assistant("\n\nAfter\n- item"));
    const completed = harness.send({ type: "turn_completed", provider: "claude" });
    expect(last.tail).toEqual([]);
    expect(last.head).toMatchObject([{ text: "Intro\n\n![Image](image.png)\n\nAfter\n- item" }]);
    expect(completed.tail).toEqual(last.head);
    expect(completed.head).toEqual([]);
  });

  it("keeps blank lines inside an open native code fence", () => {
    const harness = streamHarness();
    harness.send(assistant("Intro\n\n```ts\nconst a = 1;"));
    const result = harness.send(assistant("\n\nconst b = 2;"));
    expect(result.tail).toEqual([]);
    expect(result.head).toMatchObject([{ text: "Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;" }]);
  });

  // Codex streams a line break and the next line's indent as their own chunks.
  it("keeps a line break when a chunk ends in the next line's indent", () => {
    const harness = streamHarness();
    harness.send(assistant("```mermaid\nflowchart TD\n    A[Start] --> B[Review]\n"));
    harness.send(assistant("   "));
    const result = harness.send(assistant(" B --> C[Finish]\n```"));
    expect(result.head).toMatchObject([
      { text: "```mermaid\nflowchart TD\n    A[Start] --> B[Review]\n    B --> C[Finish]\n```" },
    ]);
  });

  // One rendering path: a fetched message is the same block group as a streamed one,
  // which is what lets find, scroll-to-message and history reveal address it by id.
  // A link reference definition stays with the paragraph that uses it, so the split
  // never leaves an empty row behind and the reference still resolves.
  it("preserves source identity through history and the live head", () => {
    const source = hydrateStreamState([
      {
        event: assistant("[Link][docs]\n\n[docs]: https://example.com\n\nClosing paragraph."),
        timestamp: new Date(1000),
      },
    ]);
    const present = (placement: "tail" | "head") =>
      rows(
        createStreamPresentation()({
          ...presentationOptions,
          tail: placement === "tail" ? source : [],
          head: placement === "head" ? source : [],
          transform: undefined,
        }),
      );
    expect(present("tail")).toEqual(source);
    const blocks = (items: StreamItem[]) =>
      items.map((item) => [item.id, item.kind === "assistant_message" ? item.text : null]);
    expect(blocks(present("head"))).toEqual(blocks(present("tail")));
  });

  // Rows are addressed by id from outside presentation, so the same text has to land on
  // the same ids whether the reader watched it arrive or opened the chat afterwards.
  it("gives a streamed message the same id as its hydrated text", () => {
    const text = "Intro paragraph.\n\n# Heading\n\n- first\n- second\n\nClosing paragraph.";
    const harness = streamHarness();
    for (let end = 8; end < text.length; end += 8) {
      harness.send(assistant(text.slice(end - 8, end)));
    }
    harness.send(assistant(text.slice(text.length - (text.length % 8 || 8))));
    const streamed = rows(harness.send({ type: "turn_completed", provider: "claude" }));
    const hydrated = rows(
      createStreamPresentation()({
        ...presentationOptions,
        tail: hydrateStreamState([{ event: assistant(text), timestamp: new Date(1000) }]),
        head: [],
        transform: undefined,
      }),
    );
    expect(streamed.map((item) => item.id)).toEqual(hydrated.map((item) => item.id));
    expect(streamed.map((item) => item.kind === "assistant_message" && item.text)).toEqual(
      hydrated.map((item) => item.kind === "assistant_message" && item.text),
    );
  });

  it("uses the canonical source that replaced the streamed message", () => {
    const harness = streamHarness();
    harness.send(assistant("Streamed answer"));
    const streamed = rows(harness.render());
    expect(streamed[0]).not.toHaveProperty("timelineCursor");
    const source = harness.source();
    const live = source.head[0];
    if (live?.kind !== "assistant_message") throw new Error("Expected a live assistant message");
    const canonical = { ...live, timelineCursor: { epoch: "epoch-1", seq: 42 } };
    const present = createStreamPresentation();
    present({ ...presentationOptions, tail: [], head: [live], transform: undefined });
    const repointed = rows(
      present({ ...presentationOptions, tail: [], head: [canonical], transform: undefined }),
    );
    expect(repointed).toMatchObject([
      {
        id: streamed[0]!.id,
        text: "Streamed answer",
        timelineCursor: { epoch: "epoch-1", seq: 42 },
      },
    ]);
  });

  it("keeps a single-paragraph message a one-block group", () => {
    const source = hydrateStreamState([
      { event: assistant("Only one paragraph."), timestamp: new Date(1000) },
    ]);
    const messageId = source[0]!.id;
    const result = createStreamPresentation()({
      ...presentationOptions,
      tail: source,
      head: [],
      transform: undefined,
    });
    expect(result.tail).toEqual(source);
    expect(result.tail[0]!.id).toBe(messageId);
  });

  it("continues to stream inline reasoning with a stable plugin row", () => {
    const harness = streamHarness(installedTransform(installProbe("reasoning")));
    const first = harness.send({
      type: "timeline",
      provider: "claude",
      item: { type: "reasoning", text: "First" },
    });
    const second = harness.send({
      type: "timeline",
      provider: "claude",
      item: { type: "reasoning", text: "\n\nSecond" },
    });
    const done = harness.send({ type: "turn_completed", provider: "claude" });
    expect(pluginData(rows(second))).toEqual([{ text: "First\n\nSecond", phase: "streaming" }]);
    expect(pluginData(rows(done))).toEqual([{ text: "First\n\nSecond", phase: "complete" }]);
    expect(rows(first)[0]?.id).toBe(rows(done)[0]?.id);
  });

  it("groups only unclaimed tools and passes unchanged tool details to the callback", () => {
    const calls = [
      toolCall("call-1", "read"),
      toolCall("call-2", "read"),
      toolCall("call-3", "bash"),
    ];
    const result = createStreamPresentation()({
      ...presentationOptions,
      isTurnActive: false,
      tail: calls,
      head: [],
      transform: installedTransform(installProbe("tool_call", 'item.name === "bash"')),
    });
    expect(result.groupsByHostId.get(result.tail[0]!.id)?.run.calls).toEqual(calls.slice(0, 2));
    expect(pluginData(rows(result))).toEqual([
      {
        callId: "call-3",
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { callId: "call-3" }, output: { callId: "call-3" } },
        phase: "complete",
      },
    ]);
  });

  it.each([
    { status: "completed", error: null },
    { status: "failed", error: { message: "Command failed" } },
    { status: "canceled", error: null },
  ] as const)("keeps a tool card's identity and full payload through $status", (completion) => {
    const harness = streamHarness(installedTransform(installProbe("tool_call")));
    const source = {
      type: "tool_call" as const,
      callId: "call-1",
      name: "bash",
      detail: { type: "shell" as const, command: "pwd", cwd: "/repo" },
      metadata: { sequence: 1 },
    };
    const running = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: {
          ...source,
          status: "running",
          error: null,
        },
      }),
    );
    const terminalItem = { ...source, ...completion };
    const terminal = rows(
      harness.send({
        type: "timeline",
        provider: "claude",
        item: {
          ...terminalItem,
        },
      }),
    );
    expect(pluginData(running)).toMatchObject([
      { callId: "call-1", status: "running", phase: "streaming" },
    ]);
    expect(pluginData(terminal)).toEqual([
      {
        callId: source.callId,
        name: source.name,
        detail: source.detail,
        metadata: source.metadata,
        phase: "complete",
        status: completion.status,
        error: terminalItem.error,
      },
    ]);
    expect(terminal.map((item) => item.id)).toEqual(running.map((item) => item.id));
  });

  it("offers one complete live source assistant message to an installed transformer", () => {
    const sourceText =
      '[IMPORTANT: User invoked the "diagnose" skill; follow its instructions. Full skill below.]\n\n# Diagnose\n\nFind the root cause.';
    const event = {
      type: "timeline" as const,
      provider: "opencode" as const,
      item: { type: "assistant_message" as const, messageId: "message-1", text: sourceText },
    };
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    const transform = installedTransform(installProbe("assistant_message"));
    const present = createStreamPresentation();

    const fetched = hydrateStreamState([{ event, timestamp }]);
    const history = present({ ...presentationOptions, tail: fetched, head: [], transform });
    expect(pluginData(history.tail)).toEqual([{ text: sourceText, phase: "complete" }]);

    const stream = applyStreamEvent({
      tail: [],
      head: [],
      event,
      timestamp,
    });

    const rendered = present({ ...presentationOptions, ...stream, transform });
    expect(pluginData([...rendered.tail, ...rendered.head])).toEqual([
      { text: sourceText, phase: "streaming" },
    ]);
  });
});

function createTimestamp(seed: number): Date {
  return new Date(`2026-01-01T00:00:${seed.toString().padStart(2, "0")}.000Z`);
}

function userMessage(id: string, seed: number): UserMessageItem {
  return {
    kind: "user_message",
    id,
    text: id,
    timestamp: createTimestamp(seed),
  };
}

function assistantMessage(
  id: string,
  seed: number,
): Extract<StreamItem, { kind: "assistant_message" }> {
  return {
    kind: "assistant_message",
    id,
    text: id,
    timestamp: createTimestamp(seed),
  };
}

describe("timeline presentation", () => {
  const present = createStreamPresentation();
  function projectTimelineItems(items: StreamItem[], transform?: TimelineItemTransform) {
    return present({ ...presentationOptions, tail: items, head: [], transform }).tail;
  }
  const envelope =
    "<spoken-input>\nPlease fix the voice chat.\n</spoken-input>\n<instruction>This message was spoken by the user. Respond using the speak tool only, not normal messages, because the user may not be looking at the chat.</instruction>";

  it.each(["live", "history"])(
    "shows only spoken words from a %s user message without mutating its source",
    (source) => {
      const item: UserMessageItem = Object.freeze({
        ...userMessage(source, 1),
        text: envelope,
        messageId: "provider-message",
        clientMessageId: "client-message",
        turnId: "turn-1",
        timelineCursor: { epoch: "epoch", seq: 12 },
      });
      const presentMessage = () =>
        present({
          ...presentationOptions,
          tail: source === "history" ? [item] : [],
          head: source === "live" ? [item] : [],
          transform: undefined,
        });
      const projected = rows(presentMessage());
      expect(projected).toEqual([{ ...item, text: "Please fix the voice chat." }]);
      const model = buildAgentStreamRenderModel({
        tail: source === "history" ? projected : [],
        head: source === "live" ? projected : [],
        isTurnActive: source === "live",
        activeTurnStartedAt: item.timestamp,
        platform: "native",
        isMobileBreakpoint: true,
      });
      const rendered = [...model.history, ...model.segments.liveHead];
      expect(rendered).toContainEqual({ ...item, text: "Please fix the voice chat." });
      expect(item.text).toBe(envelope);
      expect(rows(presentMessage())[0]).toBe(projected[0]);
    },
  );

  it("supports older envelopes and preserves multiline spoken content", () => {
    const item = {
      ...userMessage("legacy", 1),
      text: "<spoken-input>\nFirst line.\nSecond line with <example>XML</example>.\n</spoken-input>",
    };
    expect(projectTimelineItems([item])).toEqual([
      { ...item, text: "First line.\nSecond line with <example>XML</example>." },
    ]);
  });

  it("leaves ordinary messages, assistant examples and incomplete wrappers unchanged", () => {
    const items: StreamItem[] = [
      userMessage("ordinary", 1),
      { ...assistantMessage("example", 2), text: envelope },
      { ...userMessage("incomplete", 3), text: "<spoken-input>unfinished" },
      { ...userMessage("quoted", 4), text: "Explain this example: " + envelope },
      {
        ...userMessage("xml", 5),
        text: "<spoken-input>Example</spoken-input><instruction>Explain this XML.</instruction>",
      },
    ];
    expect(projectTimelineItems(items)).toEqual(items);
    expect(projectTimelineItems(items)[0]).toBe(items[0]);
  });

  it("keeps plugin transforms on the original source and respects replacements", () => {
    const source: StreamItem = { ...userMessage("spoken", 1), text: envelope };
    const inputs: string[] = [];
    const transformed = projectTimelineItems([source], ({ item, sourceId }) => {
      if (item.type === "user_message") inputs.push(item.text);
      return [
        {
          type: "plugin",
          pluginId: "test",
          id: sourceId,
          kind: "voice",
          version: 1,
          data: { text: "Custom voice row" },
        },
      ];
    });
    expect(inputs).toEqual([envelope]);
    expect(transformed).toMatchObject([{ kind: "plugin", data: { text: "Custom voice row" } }]);
    expect(projectTimelineItems([source], () => undefined)).toEqual([
      { ...source, text: "Please fix the voice chat." },
    ]);
    expect(projectTimelineItems([source], () => [])).toEqual([]);
  });
});

it("folds work before a plugin-rendered reply and leaves the reply visible", () => {
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Calculate", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "$$x^2$$", timestamp },
  ];
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: installedTransform(installProbe("assistant_message", "phase === 'complete'")),
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: false,
  });
  expect(result.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:prompt",
    "probe-plugin/reply/0",
  ]);
  expect(pluginData(result.tail)).toEqual([{ text: "$$x^2$$", phase: "complete" }]);
});

it("keeps streaming replies native, then folds work without losing manual expansion", () => {
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  const work: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Calculate", timestamp },
    toolCall("one", "Bash"),
  ];
  const reply: StreamItem = {
    kind: "assistant_message",
    id: "reply",
    text: "$$x^2$$",
    timestamp,
  };
  const input = {
    ...presentationOptions,
    transform: installedTransform(installProbe("assistant_message", "phase === 'complete'")),
    display: "collapseTurns" as const,
  };
  const present = createStreamPresentation();
  const live = present({ ...input, tail: work, head: [reply], isTurnActive: true });
  expect(rows(live).map((item) => item.id)).toEqual(["prompt", "tool-one", "reply"]);
  const completed = { ...input, tail: [...work, reply], head: [], isTurnActive: false };
  expect(present(completed).tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:prompt",
    "probe-plugin/reply/0",
  ]);
  const expandedTurnHostIds = new Set(["prompt"]);
  const opened = present({ ...completed, expandedTurnHostIds });
  expect(opened.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:prompt",
    "tool-one",
    "probe-plugin/reply/0",
  ]);
  expect(opened.turns.nestedItemIds.has("probe-plugin/reply/0")).toBe(false);
  expect(present({ ...completed, expandedTurnHostIds }).tail).toEqual(opened.tail);
  expect(present(completed).tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:prompt",
    "probe-plugin/reply/0",
  ]);
});

it.each(["full", "collapseToolCalls"] as const)(
  "leaves plugin replies and individual work visible in %s",
  (display) => {
    const timestamp = new Date("2026-01-01T00:00:00.000Z");
    const tail: StreamItem[] = [
      { kind: "user_message", id: "prompt", text: "Calculate", timestamp },
      toolCall("one", "Bash"),
      { kind: "assistant_message", id: "reply", text: "$$x^2$$", timestamp },
    ];
    const result = createStreamPresentation()({
      ...presentationOptions,
      transform: installedTransform(installProbe("assistant_message")),
      tail,
      head: [],
      display,
      isTurnActive: false,
    });
    expect(result.tail.map((item) => item.id)).toEqual([
      "prompt",
      "tool-one",
      "probe-plugin/reply/0",
    ]);
    expect(result.turns.summaryRowsByHostId.size).toBe(0);
  },
);

it("opening a turn reveals individual calls rather than another tool group", () => {
  const present = createStreamPresentation();
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    toolCall("two", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  const result = present({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: false,
    expandedTurnHostIds: new Set(["prompt"]),
  });
  expect(result.tail.map((item) => item.id)).toEqual([
    "prompt",
    "turn-summary:prompt",
    "tool-one",
    "tool-two",
    "reply",
  ]);
  expect(result.groupsByHostId.size).toBe(0);
  expect(result.readingRowReplacements.get("tool-two")).toBeUndefined();
});

it.each(["collapseToolCalls", "collapseTurns"] as const)(
  "preserves the reader when a prepend extends a group in %s",
  (display) => {
    const present = createStreamPresentation();
    const anchor = createReadingAnchor();
    const calls = [toolCall("one", "Bash"), toolCall("two", "Bash")];
    const input = {
      ...presentationOptions,
      transform: undefined,
      display,
      head: [],
      isTurnActive: false,
    };
    const partial = present({ ...input, tail: calls.slice(1) });
    anchor.reconcile(0, [{ id: partial.tail[0]!.id, top: 48, height: 200 }]);
    const completed = present({ ...input, tail: calls });
    const groupId = completed.tail[0]!.id;
    expect(anchor.getRowId(completed.readingRowReplacements)).toBe(groupId);
    expect(
      anchor.reconcile(
        0,
        [{ id: groupId, top: 448, height: 200 }],
        false,
        completed.readingRowReplacements,
      ),
    ).toBe(400);
    expect(anchor.getRowId()).toBe(groupId);
    const timestamp = new Date();
    const folded = present({
      ...input,
      display: "collapseTurns",
      tail: [
        { kind: "user_message", id: "prompt", text: "Work", timestamp },
        ...calls,
        { kind: "assistant_message", id: "reply", text: "Done", timestamp },
      ],
    });
    // Both the original partial group and its replacement resolve directly to the turn's host.
    expect(folded.readingRowReplacements.get(calls[1]!.id)).toBe("prompt");
    expect(anchor.getRowId(folded.readingRowReplacements)).toBe("prompt");
    const opened = present({ ...input, tail: calls, display: "full" });
    expect(opened.readingRowReplacements.get(calls[1]!.id)).toBeUndefined();
  },
);

it("presents received agent messages as attributed bubbles with the original turn identity", () => {
  const call = toolCall("received", "agent_message");
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  call.turnId = "turn";
  call.payload.data.agentMessage = {
    event: "message",
    sender: { id: "sender", title: "Reviewer" },
    text: "Ready",
  };
  const result = createStreamPresentation()({
    ...presentationOptions,
    showAgentInteractions: true,
    transform: undefined,
    tail: [call],
    head: [],
  });
  expect(result.tail[0]).toMatchObject({
    kind: "user_message",
    id: call.id,
    turnId: "turn",
    text: "Ready",
    sender: { id: "sender", title: "Reviewer" },
  });
});

it("reprojects retained source rows when interaction visibility changes", () => {
  const call = toolCall("received-finished", "agent_message");
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  call.payload.data.agentMessage = {
    event: "finished",
    sender: { id: "sender", title: "Reviewer" },
    text: "Done",
  };
  const present = createStreamPresentation();
  const input = {
    ...presentationOptions,
    display: "full" as const,
    transform: undefined,
    tail: [call],
    head: [],
  };

  const hidden = present({ ...input, showAgentInteractions: false });
  expect(hidden.tail).toMatchObject([{ kind: "user_message", id: call.id, text: "Done" }]);

  const shown = present({ ...input, showAgentInteractions: true });
  expect(shown.tail).toEqual([call]);
});

function sourceReport(id: string, turnId: string | undefined, message: AgentMessage) {
  const call = toolCall(id, "agent_message");
  if (call.payload.source !== "agent") throw new Error("Expected agent tool");
  call.turnId = turnId;
  call.payload.data.agentMessage = message;
  return call;
}

const reviewReport: AgentMessage = {
  event: "message",
  reportStatus: "completed",
  sender: { id: "reviewer" },
  text: "The review passed.",
};

it("keeps all source links across the live boundary, then folds exactly the settled source run", () => {
  const first = sourceReport("review", "reports", reviewReport);
  const second = sourceReport("tests", "reports", {
    event: "finished",
    sender: { id: "tester", serverId: "remote" },
    text: "Deep match in the second report",
  });
  const timestamp = new Date(0);
  const reply = {
    kind: "assistant_message" as const,
    id: "reply",
    timestamp,
    turnId: "reports",
    text: "Aggregated report",
  };
  const human = {
    kind: "user_message" as const,
    id: "human",
    timestamp,
    turnId: "human",
    text: "Next prompt",
  };
  const present = createStreamPresentation();
  const input = { ...presentationOptions, display: "collapseTurns" as const, transform: undefined };
  const live = present({ ...input, tail: [first], head: [second, reply], activeTurnId: "reports" });
  expect(rows(live).map((row) => row.id)).toEqual([first.id, second.id, reply.id]);
  expect(getAgentSourceGroup(live.tail[0]!)?.sources.map((source) => source.status)).toEqual([
    "completed",
    "finished",
  ]);

  const settled = { ...input, isTurnActive: false, tail: [first, second, reply, human], head: [] };
  const folded = present(settled);
  const summary = folded.tail[0]!;
  expect(folded.tail.map((row) => row.id)).toEqual([
    `turn-summary:${first.id}`,
    reply.id,
    human.id,
  ]);
  expect(getAgentSourceGroup(summary)?.sources.map((source) => source.sender.id)).toEqual([
    "reviewer",
    "tester",
  ]);
  expect(folded.readingRowReplacements.get(second.id)).toBe(summary.id);
  expect(folded.turns.hostIdByFoldedMessageId.get(second.id)).toBe(first.id);
  expect(folded.turns.hostIdByFoldedMessageId.has(reply.id)).toBe(false);

  const opened = present({ ...settled, expandedTurnHostIds: new Set([first.id]) });
  expect(opened.tail.map((row) => row.id)).toEqual([
    summary.id,
    first.id,
    second.id,
    reply.id,
    human.id,
  ]);
  expect(opened.turns.summaryRowsByHostId.get(first.id)?.expanded).toBe(true);
  expect(opened.tail.find((row) => row.id === second.id)).toMatchObject({
    id: second.id,
    kind: "user_message",
    text: "Deep match in the second report",
  });
  expect(opened.turns.nestedItemIds.has(second.id)).toBe(false);
  expect(present(settled).readingRowReplacements.get(second.id)).toBe(summary.id);

  const interactions = present({ ...settled, showAgentInteractions: true });
  expect(interactions.tail.find((row) => row.id === second.id)).toBe(second);
  expect(interactions.tail.some((row) => getAgentSourceGroup(row))).toBe(false);
  expect(present(settled).tail.map((row) => row.id)).toEqual([summary.id, reply.id, human.id]);
});

it("preserves human turns, warnings from a repeated sender, and independent legacy sources", () => {
  const timestamp = new Date(0);
  const human = {
    kind: "user_message" as const,
    id: "human",
    timestamp,
    turnId: "human",
    text: "Keep this prompt",
  };
  const humanReply = {
    kind: "assistant_message" as const,
    id: "human-reply",
    timestamp,
    turnId: "human",
    text: "Keep this reply",
  };
  const inHuman = sourceReport("interrupt", "human", reviewReport);
  const finished = sourceReport("finished", "background", reviewReport);
  const warning = sourceReport("blocked", "background", {
    ...reviewReport,
    reportStatus: "blocked",
  });
  const legacy = sourceReport("legacy", undefined, {
    ...reviewReport,
    reportStatus: undefined,
    text: "Ordinary message",
  });
  const secondLegacy = sourceReport("legacy-again", undefined, {
    ...reviewReport,
    reportStatus: undefined,
  });
  const present = createStreamPresentation();
  const result = present({
    ...presentationOptions,
    display: "collapseTurns",
    isTurnActive: false,
    transform: undefined,
    tail: [human, inHuman, humanReply, finished, warning, legacy, secondLegacy],
    head: [],
  });
  expect(result.tail.map((row) => row.id)).toEqual([
    human.id,
    `turn-summary:${inHuman.id}`,
    humanReply.id,
    finished.id,
    warning.id,
    legacy.id,
    secondLegacy.id,
  ]);
  expect(getAgentSourceGroup(result.tail[3]!)?.sources.map((source) => source.status)).toEqual([
    "completed",
    "blocked",
  ]);
  expect(getAgentSourceGroup(result.tail[5]!)).toMatchObject({
    firstItemId: legacy.id,
    itemCount: 1,
    sources: [{ status: "message" }],
  });
  expect(getAgentSourceGroup(result.tail[6]!)?.firstItemId).toBe(secondLegacy.id);
});

it("does not reopen the previous turn while a new run waits for its first row", () => {
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  for (const item of tail) item.turnId = "completed";
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: true,
    activeTurnId: "new",
  });
  expect(result.tail.map((item) => item.id)).toEqual(["prompt", "turn-summary:prompt", "reply"]);
});

// A sent prompt counts as activity before the daemon opens its turn, so the only known turn is
// the completed one; it must stay folded until the new turn's rows arrive.
it("keeps the previous turn folded while a sent prompt waits for its turn to open", () => {
  const timestamp = new Date();
  const tail: StreamItem[] = [
    { kind: "user_message", id: "prompt", text: "Work", timestamp },
    toolCall("one", "Bash"),
    { kind: "assistant_message", id: "reply", text: "Done", timestamp },
  ];
  for (const item of tail) item.turnId = "completed";
  const result = createStreamPresentation()({
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseTurns",
    isTurnActive: true,
    activeTurnId: null,
  });
  expect(result.tail.map((item) => item.id)).toEqual(["prompt", "turn-summary:prompt", "reply"]);
});

it("groups reasoning with tools unless Expand thinking is enabled, including setting changes", () => {
  const present = createStreamPresentation();
  const timestamp = new Date();
  const thought: StreamItem = {
    kind: "thought",
    id: "thought",
    text: "Consider this",
    status: "ready",
    timestamp,
  };
  const tail: StreamItem[] = [toolCall("one", "Bash"), thought, toolCall("two", "Bash")];
  for (const item of tail) item.turnId = "run";
  const input = {
    ...presentationOptions,
    transform: undefined,
    tail,
    head: [],
    display: "collapseToolCalls" as const,
    isTurnActive: false,
  };
  const grouped = present({ ...input, autoExpandReasoning: false });
  expect(grouped.tail).toHaveLength(1);
  expect(grouped.groupsByHostId.get("tool-one")?.run.calls).toEqual(tail);
  const separate = present({ ...input, autoExpandReasoning: true });
  expect(separate.tail.map((item) => item.id)).toEqual(["tool-one", "thought", "tool-two"]);
  expect(separate.groupsByHostId.has("thought")).toBe(false);
  const next = { ...thought, id: "next", turnId: "next-run" };
  const bounded = present({ ...input, tail: [...tail, next], autoExpandReasoning: false });
  expect(bounded.tail.map((item) => item.id)).toEqual(["tool-one", "next"]);
});

it.each([false, true])(
  "reveals raw reasoning when opening a turn (Expand thinking %s)",
  (autoExpandReasoning) => {
    const timestamp = new Date();
    const tail: StreamItem[] = [
      { kind: "user_message", id: "prompt", text: "Work", timestamp },
      { kind: "thought", id: "thought", text: "Consider this", status: "ready", timestamp },
      toolCall("one", "Bash"),
      { kind: "assistant_message", id: "reply", text: "Done", timestamp },
    ];
    const input = {
      ...presentationOptions,
      transform: undefined,
      tail,
      head: [],
      display: "collapseTurns" as const,
      isTurnActive: false,
      autoExpandReasoning,
    };
    const present = createStreamPresentation();
    const closed = present(input);
    expect(closed.tail.some((item) => item.id === "thought")).toBe(false);
    const opened = present({ ...input, expandedTurnHostIds: new Set(["prompt"]) });
    expect(opened.tail.map((item) => item.id)).toEqual([
      "prompt",
      "turn-summary:prompt",
      "thought",
      "tool-one",
      "reply",
    ]);
    expect(opened.turns.nestedItemIds.has("thought")).toBe(true);
    expect(opened.groupsByHostId.size).toBe(0);
  },
);

describe("interaction reading positions through display projections", () => {
  const timestamp = new Date("2026-11-16T00:00:00Z");
  const reply: StreamItem = {
    kind: "assistant_message",
    id: "reply",
    messageId: "reply-message",
    turnId: "turn",
    text: "Before ",
    timestamp,
  };
  const interaction = toolCall("dispatch", "paseo.send_agent_prompt");
  const allCards: TimelineItemTransform = ({ sourceId }) => [
    {
      type: "plugin",
      pluginId: "cards",
      id: sourceId,
      kind: "card",
      version: 1,
      data: {},
    },
  ];

  it("keeps the reader on the host prompt when hiding interactions removes its summary", () => {
    const prompt: StreamItem = { kind: "user_message", id: "prompt", text: "Work", timestamp };
    const input = {
      ...presentationOptions,
      transform: undefined,
      tail: [prompt, interaction, reply],
      head: [],
      display: "collapseTurns" as const,
      isTurnActive: false,
    };
    const present = createStreamPresentation();
    const shown = present({ ...input, showAgentInteractions: true });
    expect(ids(shown.tail)).toEqual(["prompt", "turn-summary:prompt", "reply"]);
    const anchor = createReadingAnchor();
    anchor.reconcile(0, [{ id: "turn-summary:prompt", top: 48, height: 150 }]);

    const hidden = present(input);
    expect(ids(hidden.tail)).toEqual(["prompt", "reply"]);
    expect(anchor.getRowId(hidden.readingRowReplacements)).toBe("prompt");
  });

  it("maps old plugin rows and merged fragments to the current visible plugin host", () => {
    const fragment = { ...reply, id: "fragment", text: "after" };
    const tail = [reply, interaction, fragment];
    const present = createStreamPresentation();
    const input = {
      ...presentationOptions,
      tail,
      head: [],
      transform: allCards,
      display: "full" as const,
    };
    const shown = present({ ...input, showAgentInteractions: true });
    expect(ids(shown.tail)).toEqual(["cards/reply", "cards/tool-dispatch", "cards/fragment"]);
    const hidden = present(input);
    expect(ids(hidden.tail)).toEqual(["cards/reply"]);
    for (const id of ["cards/tool-dispatch", "cards/fragment", "tool-dispatch", "fragment"]) {
      expect(hidden.readingRowReplacements.get(id)).toBe("cards/reply");
    }
    expect(hidden.readingRowReplacements.get("cards/reply")).toBeUndefined();
  });

  it.each(["collapseToolCalls", "collapseTurns"] as const)(
    "follows hidden interactions into the current %s host",
    (display) => {
      const prompt: StreamItem = { kind: "user_message", id: "prompt", text: "Check", timestamp };
      const finalReply: StreamItem = { ...reply, id: "final", text: "Done" };
      const tools = [toolCall("one", "Bash"), toolCall("two", "Bash")];
      const transform: TimelineItemTransform = (input) => {
        if (input.sourceId !== interaction.id) return undefined;
        return allCards(input);
      };
      const input = {
        ...presentationOptions,
        transform,
        tail: [prompt, ...tools, interaction, finalReply],
        head: [],
        display,
        isTurnActive: false,
      };
      const present = createStreamPresentation();
      present({ ...input, display: "full", showAgentInteractions: true });
      const hidden = present(input);
      const expectedHost = display === "collapseTurns" ? "prompt" : "tool-one";
      expect(hidden.readingRowReplacements.get("cards/tool-dispatch")).toBe(expectedHost);
      expect(hidden.readingRowReplacements.get("tool-dispatch")).toBe(expectedHost);
      expect(ids(hidden.tail)).toContain(expectedHost);
      const expanded = present({
        ...input,
        display: "collapseTurns",
        expandedTurnHostIds: new Set(["prompt"]),
      });
      expect(expanded.readingRowReplacements.get("tool-dispatch")).toBe("tool-two");
      expect(expanded.readingRowReplacements.get("tool-two")).toBeUndefined();
    },
  );

  it("maps a hidden interaction through a plugin work row into a folded or expanded turn", () => {
    const prompt: StreamItem = { kind: "user_message", id: "prompt", text: "Check", timestamp };
    const preliminary = { ...reply, id: "preliminary", messageId: "first-message" };
    const finalReply = { ...reply, id: "final", messageId: "last-message", text: "Done" };
    const transform: TimelineItemTransform = (input) => {
      if (input.item.type === "user_message") return undefined;
      return allCards(input);
    };
    const input = {
      ...presentationOptions,
      transform,
      tail: [prompt, preliminary, interaction, finalReply],
      head: [],
      display: "collapseTurns" as const,
      isTurnActive: false,
    };
    const present = createStreamPresentation();
    present({ ...input, display: "full", showAgentInteractions: true });
    const folded = present(input);
    expect(folded.readingRowReplacements.get("cards/tool-dispatch")).toBe("prompt");
    const expanded = present({ ...input, expandedTurnHostIds: new Set(["prompt"]) });
    expect(expanded.readingRowReplacements.get("tool-dispatch")).toBe("cards/preliminary");
    expect(expanded.readingRowReplacements.get("cards/preliminary")).toBeUndefined();
    expect(expanded.turns.nestedItemIds.has("cards/preliminary")).toBe(true);
  });

  it("resolves plugin changes to real rows and never returns a removed target", () => {
    const input = {
      ...presentationOptions,
      tail: [reply, interaction],
      head: [],
      display: "full" as const,
    };
    const present = createStreamPresentation();
    present({ ...input, transform: undefined });
    const plugin = present({ ...input, transform: allCards });
    expect(plugin.readingRowReplacements.get("reply")).toBe("cards/reply");
    const native = present({ ...input, transform: undefined });
    expect(native.readingRowReplacements.get("cards/reply")).toBe("reply");
    const removed = present({ ...input, transform: () => [] });
    expect(removed.tail).toEqual([]);
    expect(removed.readingRowReplacements.get("tool-dispatch")).toBeUndefined();
    expect(removed.readingRowReplacements.get("reply")).toBeUndefined();
  });

  it("does not rebuild retained row identities on live text updates", () => {
    let historyIdReads = 0;
    const first: StreamItem = {
      ...reply,
      id: "history",
      messageId: "old-message",
      turnId: "old-turn",
    };
    Object.defineProperty(first, "id", {
      get() {
        historyIdReads++;
        return "history";
      },
    });
    const tail = [first, { ...reply, id: "boundary", messageId: "boundary-message" }];
    const present = createStreamPresentation();
    const input = { ...presentationOptions, tail, transform: undefined, display: "full" as const };
    const initial = present({ ...input, head: [{ ...reply, text: "A" }] });
    const firstReads = historyIdReads;
    const grown = present({ ...input, head: [{ ...reply, text: "AB" }] });
    expect(grown.tail).toBe(initial.tail);
    expect(historyIdReads).toBe(firstReads);
  });

  function ids(items: StreamItem[]): string[] {
    return items.map((item) => item.id);
  }
});

describe("result visibility projection", () => {
  const timestamp = new Date();
  const prompt: StreamItem = { kind: "user_message", id: "prompt", text: "Work", timestamp };
  const reply: StreamItem = { kind: "assistant_message", id: "reply", text: "Done", timestamp };
  const process: StreamItem = {
    kind: "assistant_message",
    id: "process",
    text: "Progress",
    timestamp,
  };

  function successfulCall(id: string) {
    const item = toolCall(id, "Bash");
    if (item.payload.source !== "agent") throw new Error("Expected agent tool");
    item.payload.data.detail = { type: "shell", command: "pwd", exitCode: 0 };
    return item;
  }

  it("keeps the expanded summary host when an adjacent call succeeds or history is prepended", () => {
    const present = createStreamPresentation();
    const a = successfulCall("a");
    const b = successfulCall("b");
    const earlier = successfulCall("earlier");
    const running = successfulCall("a");
    if (running.payload.source !== "agent") throw new Error("Expected agent tool");
    running.payload.data.status = "running";
    const input = {
      ...presentationOptions,
      display: "hideSuccessful" as const,
      expandedTurnHostIds: new Set([b.id]),
      transform: undefined,
      head: [],
    };
    const active = present({ ...input, tail: [prompt, running, b] });
    expect(active.tail.map((row) => row.id)).toEqual([
      prompt.id,
      a.id,
      "turn-summary:tool-b",
      b.id,
    ]);
    const settled = present({ ...input, tail: [prompt, a, b] });
    expect(settled.tail.map((row) => row.id)).toEqual([
      prompt.id,
      "turn-summary:tool-b",
      a.id,
      b.id,
    ]);
    const prepended = [prompt, earlier, a, b];
    const searched = present({ ...input, tail: prepended, revealedMessageId: b.id });
    expect(searched.tail.map((row) => row.id)).toEqual([
      prompt.id,
      "turn-summary:tool-earlier",
      b.id,
    ]);
    const restored = present({ ...input, tail: prepended });
    expect(restored.readingRowReplacements.get("turn-summary:tool-earlier")).toBe(
      "turn-summary:tool-b",
    );
    expect(restored.tail.map((row) => row.id)).toEqual([
      prompt.id,
      "turn-summary:tool-b",
      earlier.id,
      a.id,
      b.id,
    ]);
    const closed = present({ ...input, tail: prepended, expandedTurnHostIds: new Set() });
    expect(closed.tail.map((row) => row.id)).toEqual([prompt.id, "turn-summary:tool-b"]);
    expect(closed.readingRowReplacements.get(a.id)).toBe("turn-summary:tool-b");
  });

  it("maps a replaced summary to the surviving expanded summary when two groups merge", () => {
    const present = createStreamPresentation();
    const a = successfulCall("a");
    const running = successfulCall("middle");
    if (running.payload.source !== "agent") throw new Error("Expected agent tool");
    running.payload.data.status = "running";
    const b = successfulCall("b");
    const input = {
      ...presentationOptions,
      display: "hideSuccessful" as const,
      expandedTurnHostIds: new Set([b.id]),
      head: [],
      transform: undefined,
    };
    const active = present({ ...input, tail: [prompt, a, running, b] });
    expect(active.tail.map((row) => row.id)).toEqual([
      prompt.id,
      "turn-summary:tool-a",
      running.id,
      "turn-summary:tool-b",
      b.id,
    ]);
    const tail = [prompt, a, successfulCall("middle"), b];
    const merged = present({ ...input, tail });
    expect(merged.tail.map((row) => row.id)).toEqual([
      prompt.id,
      "turn-summary:tool-b",
      a.id,
      running.id,
      b.id,
    ]);
    expect(merged.readingRowReplacements.get("turn-summary:tool-a")).toBe("turn-summary:tool-b");
  });

  it("moves the tool-only footer to its collapsed summary and shows it once in either state", () => {
    const present = createStreamPresentation();
    const first = successfulCall("first");
    first.timestamp = new Date(timestamp.getTime() + 1_000);
    const last = successfulCall("last");
    last.timestamp = new Date(timestamp.getTime() + 5_000);
    last.turnMetrics = [{ label: "Model", value: "Codex" }];
    const input = {
      ...presentationOptions,
      display: "hideSuccessful" as const,
      tail: [prompt, first, last],
      head: [],
      transform: undefined,
      isTurnActive: false,
      keepTurnDetailVisible: keepsMainTimelineDetailVisible,
    };
    const platform = "web";
    const isMobileBreakpoint = false;
    const strategy = resolveStreamRenderStrategy({ platform, isMobileBreakpoint });
    for (const expanded of [false, true]) {
      const result = present({
        ...input,
        expandedTurnHostIds: new Set(expanded ? [first.id] : []),
      });
      const summary = result.tail[1]!;
      const expectedHost = expanded ? last.id : summary.id;
      expect(result.sourceTail.at(-1)).toBe(last);
      if (!expanded) {
        expect(getResultVisibilitySummary(summary)).toMatchObject({
          kind: "turn_summary",
          expanded,
        });
      }
      const rendered = buildAgentStreamRenderModel({
        isTurnActive: false,
        activeTurnStartedAt: null,
        tail: result.tail,
        head: result.head,
        platform,
        isMobileBreakpoint,
      });
      const layout = layoutStream({
        strategy,
        isTurnActive: false,
        history: rendered.history,
        liveHead: rendered.segments.liveHead,
        timingByItemId: rendered.turnTiming.byItemId,
      });
      expect(layout.auxiliaryTurnFooter).toMatchObject({
        itemId: expectedHost,
        turnMetrics: last.turnMetrics,
        timing: { completedAt: last.timestamp, durationMs: 5_000 },
      });
      expect(layout.history.filter((row) => row.completedFooter)).toEqual([]);
    }
  });

  it.each(["latest", "historical"] as const)(
    "keeps one original tool statistic when a plugin replaces the %s terminal tool",
    (position) => {
      const present = createStreamPresentation();
      const terminal = successfulCall("terminal");
      terminal.turnMetrics = [{ label: "Completed work", value: "12 files" }];
      const input = {
        ...presentationOptions,
        display: "hideSuccessful" as const,
        tail: [prompt, terminal],
        head: position === "latest" ? [] : [{ ...prompt, id: "next", turnId: "next" }, reply],
        transform: installedTransform(installProbe("tool_call")),
        isTurnActive: false,
      };
      const platform = "web";
      const isMobileBreakpoint = false;
      const strategy = resolveStreamRenderStrategy({ platform, isMobileBreakpoint });
      for (const expanded of [false, true, false]) {
        const result = present({
          ...input,
          expandedTurnHostIds: new Set(expanded ? [terminal.id] : []),
        });
        const displayedTail = result.tail;
        expect(displayedTail.filter((row) => row.kind === "plugin")).toHaveLength(expanded ? 1 : 0);
        const rendered = buildAgentStreamRenderModel({
          isTurnActive: false,
          activeTurnStartedAt: null,
          tail: displayedTail,
          head: result.head,
          platform,
          isMobileBreakpoint,
        });
        const layout = layoutStream({
          strategy,
          isTurnActive: false,
          history: rendered.history,
          liveHead: rendered.segments.liveHead,
          timingByItemId: rendered.turnTiming.byItemId,
        });
        const inline = [...layout.history, ...layout.liveHead].flatMap((row) =>
          row.completedFooter?.turnMetrics?.length ? [row.completedFooter] : [],
        );
        const auxiliary = layout.auxiliaryTurnFooter;
        const footers = auxiliary?.turnMetrics?.length ? [...inline, auxiliary] : inline;
        expect(footers).toMatchObject([
          {
            itemId: expanded ? `probe-plugin/${terminal.id}/0` : `turn-summary:${terminal.id}`,
            turnMetrics: terminal.turnMetrics,
          },
        ]);
        expect(inline).toHaveLength(position === "latest" ? 0 : 1);
      }
    },
  );

  it("hides Main Control process replies with stats and preserves explicit exceptional rows", () => {
    const present = createStreamPresentation();
    const failure = successfulCall("failure");
    const unverified = successfulCall("unverified");
    if (failure.payload.source !== "agent" || unverified.payload.source !== "agent") {
      throw new Error("Expected agent tools");
    }
    failure.payload.data.status = "failed";
    unverified.payload.data.metadata = { verified: false };
    const canceled = { ...process, id: "canceled", turnCanceled: true as const };
    const preliminary = { ...process, turnMetrics: [{ label: "Model", value: "Codex" }] };
    const result = present({
      ...presentationOptions,
      display: "zen",
      tail: [prompt, preliminary, failure, canceled, unverified],
      head: [reply],
      transform: undefined,
      isTurnActive: false,
      keepTurnDetailVisible: keepsMainTimelineDetailVisible,
    });
    expect(result.tail).toEqual([prompt, failure, canceled, unverified]);
    expect(result.head).toEqual([reply]);
  });

  it("keeps both legacy replies when first entering Zen after a background turn finished in Full", () => {
    const observeTurn = createZenTurnObserver();
    const present = createStreamPresentation(observeTurn);
    const startedAt = new Date(timestamp.getTime() + 1_000);
    const draft = { ...process, timestamp: startedAt };
    const final = { ...reply, id: "background-final", timestamp: startedAt };
    const full = {
      ...presentationOptions,
      display: "full" as const,
      transform: undefined,
      tail: [reply],
      head: [draft, final],
      isTurnActive: false,
    };
    expect(rows(present({ ...full, isTurnActive: true, activeTurnStartedAt: startedAt }))).toEqual([
      reply,
      draft,
      final,
    ]);
    const settled = { ...full, tail: [reply, draft, final], head: [] };
    expect(rows(present(settled))).toEqual([reply, draft, final]);
    const zen = { ...settled, display: "zen" as const };
    for (const project of [present, createStreamPresentation(observeTurn)]) {
      expect(rows(project(zen))).toEqual([reply, final]);
    }
    expect(rows(createStreamPresentation()(zen))).toEqual([final]);
  });

  it("leaves an omitted canonical final reply omitted instead of promoting its process", () => {
    const present = createStreamPresentation();
    const transform: TimelineItemTransform = ({ sourceId }) =>
      sourceId === reply.id ? [] : undefined;
    const input = {
      ...presentationOptions,
      display: "zen" as const,
      tail: [prompt, process],
      head: [reply],
      transform,
      isTurnActive: false,
    };
    const hidden = present(input);
    expect(hidden.tail).toEqual([prompt]);
    expect(hidden.head).toEqual([]);
    expect(hidden.sourceHead).toEqual([reply]);
    const selected = present({ ...input, revealedMessageId: reply.id });
    expect(selected.tail).toEqual([prompt]);
    expect(selected.head).toEqual([reply]);
    expect(present(input).head).toEqual([]);
  });

  it("preserves the reading row through running, success, and a single search hit", () => {
    const present = createStreamPresentation();
    const before = successfulCall("before");
    const call = successfulCall("same");
    const running = successfulCall("same");
    if (running.payload.source !== "agent") throw new Error("Expected agent tool");
    running.payload.data.status = "running";
    const transform = installedTransform(installProbe("tool_call"));
    const input = {
      ...presentationOptions,
      display: "hideSuccessful" as const,
      transform,
      head: [],
    };
    const anchor = createReadingAnchor();
    const active = present({ ...input, tail: [prompt, before, running] });
    const activeRow = active.tail[2]!;
    expect(getStreamItemMessageId(activeRow)).toBe(call.id);
    anchor.reconcile(0, [{ id: activeRow.id, top: 32, height: 100 }]);

    const tail = [prompt, before, call, reply];
    const settled = present({ ...input, tail, isTurnActive: false });
    expect(settled.tail.map((row) => row.id)).toEqual([
      prompt.id,
      "turn-summary:tool-before",
      reply.id,
    ]);
    expect(settled.sourceTail).toEqual(tail);
    expect(anchor.getRowId(settled.readingRowReplacements)).toBe("turn-summary:tool-before");

    const selected = present({ ...input, tail, isTurnActive: false, revealedMessageId: call.id });
    expect(selected.tail.map(getStreamItemMessageId)).toEqual([
      prompt.id,
      "turn-summary:tool-before",
      call.id,
      reply.id,
    ]);
    expect(selected.tail[2]?.id).toBe(activeRow.id);
    expect(selected.groupsByHostId.has(activeRow.id)).toBe(false);

    const closed = present({ ...input, tail, isTurnActive: false, revealedMessageId: null });
    expect(closed.tail.map((row) => row.id)).toEqual(settled.tail.map((row) => row.id));
    expect(closed.readingRowReplacements.get(activeRow.id)).toBe("turn-summary:tool-before");
  });

  it("keeps split plugin replies addressable and restores only the selected source a plugin removed", () => {
    const present = createStreamPresentation();
    const hiddenByPlugin = { ...process, id: "omitted" };
    const transform: TimelineItemTransform = ({ item, sourceId }) => {
      if (sourceId === hiddenByPlugin.id) return [];
      if (item.type !== "assistant_message") return undefined;
      return ["first", "second"].map((fragment) => ({
        type: "plugin",
        pluginId: "cards",
        id: `${sourceId}-${fragment}`,
        kind: "card",
        version: 1,
        data: {},
      }));
    };
    const tail = [prompt, process, hiddenByPlugin, reply];
    const input = {
      ...presentationOptions,
      display: "zen" as const,
      tail,
      head: [],
      transform,
      isTurnActive: false,
    };

    expect(present(input).tail.map(getStreamItemMessageId)).toEqual([
      prompt.id,
      reply.id,
      reply.id,
    ]);
    const selected = present({ ...input, revealedMessageId: process.id });
    expect(selected.tail.map(getStreamItemMessageId)).toEqual([
      prompt.id,
      process.id,
      process.id,
      reply.id,
      reply.id,
    ]);
    const switched = present({ ...input, revealedMessageId: hiddenByPlugin.id });
    expect(switched.tail.map(getStreamItemMessageId)).toEqual([
      prompt.id,
      hiddenByPlugin.id,
      reply.id,
      reply.id,
    ]);
    expect(switched.sourceTail).toEqual(tail);
    expect(switched.readingRowReplacements.get("cards/process-first")).toBe(prompt.id);
  });

  it("keeps the same reading offset and window boundary after Find restores an omitted reply", () => {
    const present = createStreamPresentation();
    const oldPrompt = { ...prompt, turnId: "old" };
    const omittedReply = { ...reply, turnId: "old" };
    const nextPrompt = { ...prompt, id: "next", turnId: "next" };
    const tail = [oldPrompt, omittedReply, nextPrompt];
    const input = {
      ...presentationOptions,
      display: "zen" as const,
      tail,
      head: [],
      transform: (({ sourceId }) => {
        if (sourceId === omittedReply.id) return [];
        if (sourceId !== oldPrompt.id) return undefined;
        return ["first", "second"].map((part) => ({
          type: "plugin",
          pluginId: "cards",
          id: part,
          kind: "card",
          version: 1,
          data: {},
        }));
      }) satisfies TimelineItemTransform,
      isTurnActive: false,
    };

    for (const display of ["zen", "full", "zen"] as const) {
      const reading = createReadingAnchor();
      const found = present({ ...input, revealedMessageId: omittedReply.id });
      expect(found.tail.map((row) => row.id)).toEqual([
        "cards/first",
        "cards/second",
        omittedReply.id,
        nextPrompt.id,
      ]);
      const oldScrollTop = 200;
      reading.reconcile(oldScrollTop, [{ id: omittedReply.id, top: 176, height: 80 }]);
      const closed = present({ ...input, display, revealedMessageId: null });
      expect(closed.tail.map((row) => row.id)).toEqual([
        "cards/first",
        "cards/second",
        nextPrompt.id,
      ]);
      expect(closed.readingRowReplacements.getExplicit(omittedReply.id)).toBeUndefined();
      expect(reading.getRowId(closed.readingRowReplacements)).toBe("cards/first");
      const scrollTop = reading.reconcile(
        oldScrollTop,
        [{ id: "cards/first", top: 50, height: 80 }],
        false,
        closed.readingRowReplacements,
      );
      expect(50 - scrollTop).toBe(176 - oldScrollTop);

      // The paging projection has never displayed the restored row.
      const permanent = createStreamPresentation()({ ...input, display });
      const source = indexHistoryWindowSource(tail);
      const start = resolveHistoryWindowStart({
        source,
        rows: indexHistoryWindowRows(source, permanent.tail),
        replacements: permanent.readingRowReplacements,
        boundary: 1,
      });
      expect(permanent.tail[start]?.id).toBe("cards/first");
    }
  });

  it("keeps the reading offset on the adjacent live row when Find closes", () => {
    const present = createStreamPresentation();
    const omittedReply = { ...reply, timelineCursor: { epoch: "current", seq: 1 } };
    const liveReply = {
      ...reply,
      id: "live-reply",
      timelineCursor: { epoch: "current", seq: 2 },
    };
    const input = {
      ...presentationOptions,
      display: "zen" as const,
      tail: [omittedReply],
      head: [liveReply],
      transform: (({ sourceId }) =>
        sourceId === omittedReply.id ? [] : undefined) satisfies TimelineItemTransform,
      isTurnActive: false,
    };
    const reading = createReadingAnchor();
    const found = present({ ...input, revealedMessageId: omittedReply.id });
    expect(found.tail).toEqual([omittedReply]);
    reading.reconcile(200, [{ id: omittedReply.id, top: 176, height: 80 }]);

    const closed = present({ ...input, revealedMessageId: null });
    expect(closed.tail).toEqual([]);
    expect(closed.head).toEqual([liveReply]);
    expect(closed.readingRowReplacements.get(omittedReply.id)).toBe(liveReply.id);
    expect(closed.readingRowReplacements.getExplicit(omittedReply.id)).toBeUndefined();
    const scrollTop = reading.reconcile(
      200,
      [{ id: liveReply.id, top: 50, height: 80 }],
      false,
      closed.readingRowReplacements,
    );
    expect(50 - scrollTop).toBe(176 - 200);

    const differentEpoch = present({
      ...input,
      head: [{ ...liveReply, timelineCursor: { epoch: "next", seq: 1 } }],
    });
    expect(differentEpoch.head.map((row) => row.id)).toEqual([liveReply.id]);
    expect(differentEpoch.readingRowReplacements.get(omittedReply.id)).toBeUndefined();

    const interveningReply = {
      ...reply,
      id: "intervening-reply",
      timelineCursor: { epoch: "different", seq: 1 },
    };
    const transform: TimelineItemTransform = ({ sourceId }) =>
      sourceId === omittedReply.id || sourceId === interveningReply.id ? [] : undefined;
    const historyPrompt = { ...prompt, timelineCursor: { epoch: "current", seq: 2 } };
    for (const [sourceSegment, tail, head, candidate] of [
      ["tail", [omittedReply, interveningReply], [liveReply], liveReply],
      ["head", [historyPrompt], [interveningReply, omittedReply], historyPrompt],
    ] as const) {
      const segmentInput = { ...input, tail: [...tail], head: [...head], transform };
      const selected = present({ ...segmentInput, revealedMessageId: omittedReply.id });
      expect(selected[sourceSegment]).toEqual([omittedReply]);
      const afterFind = present({ ...segmentInput, revealedMessageId: null });
      expect(afterFind[sourceSegment]).toEqual([]);
      expect([...afterFind.tail, ...afterFind.head]).toEqual([candidate]);
      expect
        .soft(afterFind.readingRowReplacements.get(omittedReply.id), `from ${sourceSegment}`)
        .toBeUndefined();
    }
  });

  it("uses a following source at the front of the window and leaves unknown sources unmapped", () => {
    const present = createStreamPresentation();
    const input = {
      ...presentationOptions,
      display: "zen" as const,
      tail: [reply, prompt],
      head: [],
      transform: (({ sourceId }) =>
        sourceId === reply.id ? [] : undefined) satisfies TimelineItemTransform,
      isTurnActive: false,
    };
    expect(present(input).readingRowReplacements.get(reply.id)).toBe(prompt.id);
    const empty = present({ ...input, tail: [reply] });
    expect(empty.tail).toEqual([]);
    expect(empty.readingRowReplacements.get(reply.id)).toBeUndefined();
    const reset = createStreamPresentation()({ ...input, tail: [prompt] });
    expect(reset.readingRowReplacements.get(reply.id)).toBeUndefined();
  });

  it.each(["hideSuccessful", "zen"] as const)(
    "preserves a Main Control prompt, its protected action, and already-hidden interactions in %s",
    (display) => {
      const protectedCall = successfulCall("protected");
      const dispatch = toolCall("dispatch", "paseo.send_agent_prompt");
      const tail = [prompt, protectedCall, dispatch, reply];
      const result = createStreamPresentation()({
        ...presentationOptions,
        display,
        tail,
        head: [],
        transform: undefined,
        isTurnActive: false,
        keepTurnDetailVisible: (item) => item.id === protectedCall.id,
        revealedMessageId: dispatch.id,
      });
      expect(result.tail).toEqual([prompt, protectedCall, reply]);
      expect(result.sourceTail).toEqual([prompt, protectedCall, reply]);
    },
  );

  it.each(["hideSuccessful", "zen"] as const)(
    "keeps the Open subagent action on its own legacy Main Control prompt in %s",
    (display) => {
      const ownPrompt: UserMessageItem = {
        ...prompt,
        messageId: "root",
        turnId: "first",
        timelineCursor: { epoch: "epoch", seq: 1 },
      };
      const otherPrompt: UserMessageItem = {
        ...prompt,
        id: "other",
        messageId: "other-root",
        turnId: "second",
        timelineCursor: { epoch: "epoch", seq: 3 },
      };
      const dispatch = toolCall("receipt", "paseo.create_agent");
      if (dispatch.payload.source !== "agent") throw new Error("Expected agent tool");
      dispatch.turnId = "first";
      dispatch.timelineCursor = { epoch: "epoch", seq: 2 };
      dispatch.payload.data.detail = {
        type: "unknown",
        input: {},
        output: {
          topicDelegation: {
            rootMessageId: "root",
            messageId: "dispatch",
            serverId: "host",
            agentId: "child",
          },
        },
      };
      const tail = [ownPrompt, dispatch, otherPrompt, { ...reply, turnId: "second" }];
      // The view builds the subagent index from canonical rows, then resolves the action
      // against the rendered prompt. Reuse that boundary for legacy prompts with no topic.
      const indexed = indexTimelineSubagents({
        serverId: "host",
        workspaceId: "workspace",
        mainAgentId: "main",
        timeline: [tail],
        coverage: { epoch: "epoch", startSeq: 1, endSeq: 3 },
      });
      const presented = createStreamPresentation()({
        ...presentationOptions,
        display,
        tail,
        head: [],
        transform: undefined,
        isTurnActive: false,
        keepTurnDetailVisible: keepsMainTimelineDetailVisible,
      });
      const prompts = presented.tail.filter((row) => row.kind === "user_message");
      expect(prompts).toEqual([ownPrompt, otherPrompt]);
      expect(resolveTimelineSubagentAction(indexed, prompts[0]!)).toMatchObject({
        kind: "open",
        target: { serverId: "host", agentId: "child" },
      });
      expect(resolveTimelineSubagentAction(indexed, prompts[1]!)).toBeUndefined();
    },
  );
});

describe("Main Control hideSubagentReportsInStream presentation policy", () => {
  const ts = new Date("2026-12-04T09:00:00.000Z");

  it("hides structured subagent reports across history/head and display modes while preserving sourceTail/sourceHead, Main replies, and peer messages", () => {
    const prompt: UserMessageItem = {
      kind: "user_message",
      id: "u-main",
      messageId: "m-main",
      turnId: "turn-1",
      timelineCursor: { epoch: "ep-hide", seq: 1 },
      timestamp: ts,
      text: "Report to parent (completed): 请帮我查一下接口超时原因",
    };
    const dispatchReply: StreamItem = {
      kind: "assistant_message",
      id: "a-dispatch",
      messageId: "m-dispatch",
      turnId: "turn-1",
      timelineCursor: { epoch: "ep-hide", seq: 2 },
      timestamp: ts,
      text: "已分派子会话排查，完成后立即汇总给你。",
    };
    const explicitReport = sourceReport("rep-explicit", "turn-1", {
      event: "message",
      reportStatus: "completed",
      reportKind: "finding",
      sender: { id: "sub-1", title: "Investigator" },
      text: "Report to parent (completed): RAW_SUBAGENT_SECRET_FINDING",
      rootMessageId: "m-main",
    });
    explicitReport.timelineCursor = { epoch: "ep-hide", seq: 3 };
    const finishNotice = sourceReport("rep-finish", "turn-1", {
      event: "finished",
      sender: { id: "sub-2", title: "Runner" },
      text: "Agent sub-2 finished.\nRAW_FINISH_BODY",
      rootMessageId: "m-main",
    });
    finishNotice.timelineCursor = { epoch: "ep-hide", seq: 4 };
    const legacySenderEnvelope: UserMessageItem = {
      kind: "user_message",
      id: "rep-legacy-sender",
      turnId: "turn-1",
      timelineCursor: { epoch: "ep-hide", seq: 5 },
      timestamp: ts,
      sender: { id: "sub-legacy", title: "Legacy Child" },
      text: "RAW_LEGACY_SENDER_REPORT",
    };
    const peerMessage = sourceReport("peer-align", "turn-1", {
      event: "message",
      sender: { id: "peer-root", serverId: "srv-peer", title: "[other_ws] Root" },
      text: "Workspace: other_ws · align (hop 1/4)\n\nProtocol confirmed.",
    });
    peerMessage.timelineCursor = { epoch: "ep-hide", seq: 6 };
    const finalReply: StreamItem = {
      kind: "assistant_message",
      id: "a-final",
      messageId: "m-final",
      turnId: "turn-1",
      timelineCursor: { epoch: "ep-hide", seq: 7 },
      timestamp: ts,
      text: "主控最终翻译结论：接口超时由上游读超时配置过短引起。",
    };
    const liveHeadReport = sourceReport("rep-head", "turn-2", {
      event: "message",
      reportStatus: "blocked",
      reportKind: "confirmation",
      sender: { id: "sub-3", title: "Deployer" },
      text: "Report to parent (blocked): RAW_LIVE_HEAD_CONFIRMATION",
    });
    liveHeadReport.timelineCursor = { epoch: "ep-hide", seq: 8 };

    expect(isSubagentReportStreamItem(prompt)).toBe(false);
    expect(isSubagentReportStreamItem(dispatchReply)).toBe(false);
    expect(isSubagentReportStreamItem(peerMessage)).toBe(false);
    expect(isSubagentReportStreamItem(explicitReport)).toBe(true);
    expect(isSubagentReportStreamItem(finishNotice)).toBe(true);
    expect(isSubagentReportStreamItem(legacySenderEnvelope)).toBe(true);
    expect(isSubagentReportStreamItem(liveHeadReport)).toBe(true);

    const tail: StreamItem[] = [
      prompt,
      dispatchReply,
      explicitReport,
      finishNotice,
      legacySenderEnvelope,
      peerMessage,
      finalReply,
    ];
    const head: StreamItem[] = [liveHeadReport];

    for (const display of ["full", "collapseTurns", "hideSuccessful", "zen"] as const) {
      for (const showAgentInteractions of [false, true]) {
        const presented = createStreamPresentation()({
          ...presentationOptions,
          display,
          showAgentInteractions,
          hideSubagentReportsInStream: true,
          revealedMessageId: explicitReport.id,
          tail,
          head,
          transform: undefined,
          isTurnActive: false,
        });
        const visibleIds = [...presented.tail, ...presented.head].map((row) => row.id);
        expect(visibleIds).not.toContain(explicitReport.id);
        expect(visibleIds).not.toContain(finishNotice.id);
        expect(visibleIds).not.toContain(legacySenderEnvelope.id);
        expect(visibleIds).not.toContain(liveHeadReport.id);
        expect(visibleIds).not.toContain(`turn-summary:${explicitReport.id}`);
        expect(visibleIds).not.toContain(`turn-summary:${finishNotice.id}`);
        expect(visibleIds).toContain(prompt.id);
        expect(visibleIds).toContain(finalReply.id);
        expect(visibleIds).toContain(peerMessage.id);
        if (display === "full" || display === "hideSuccessful") {
          expect(visibleIds).toContain(dispatchReply.id);
        }
        // Raw source lanes retain structured reports for the left 3-category directory.
        expect(presented.sourceTail.map((row) => row.id)).toContain(explicitReport.id);
        expect(presented.sourceTail.map((row) => row.id)).toContain(finishNotice.id);
        expect(presented.sourceHead.map((row) => row.id)).toContain(liveHeadReport.id);
        // Searchable lanes exclude hidden subagent reports so Find never resurrects them.
        expect(presented.searchableTail.map((row) => row.id)).not.toContain(explicitReport.id);
        expect(presented.searchableTail.map((row) => row.id)).not.toContain(finishNotice.id);
        expect(presented.searchableTail.map((row) => row.id)).not.toContain(
          legacySenderEnvelope.id,
        );
        expect(presented.searchableHead.map((row) => row.id)).not.toContain(liveHeadReport.id);
        expect(presented.hiddenSubagentReportIds.has(explicitReport.id)).toBe(true);
        expect(presented.hiddenSubagentReportIds.has(liveHeadReport.id)).toBe(true);
      }
    }

    // Default (non-main-control / independent subagent tab) keeps original report presentation
    // (folded behind its explicit turn-summary in closed turns, and raw in live head).
    const defaultPresented = createStreamPresentation()({
      ...presentationOptions,
      display: "full",
      hideSubagentReportsInStream: false,
      tail,
      head,
      transform: undefined,
      isTurnActive: false,
    });
    expect(defaultPresented.tail.map((row) => row.id)).toContain(
      `turn-summary:${explicitReport.id}`,
    );
    expect(defaultPresented.head.map((row) => row.id)).toContain(liveHeadReport.id);
    expect(defaultPresented.searchableTail).toBe(defaultPresented.sourceTail);
  });

  it("falls back to the confirmed user prompt instead of guessing a completed Main reply from local loaded history", () => {
    const prompt1: UserMessageItem = {
      kind: "user_message",
      id: "u-1",
      messageId: "m-1",
      turnId: "t-1",
      timestamp: ts,
      text: "请并行检查两端配置",
    };
    const rep1a = sourceReport("rep-1a", "t-1", {
      event: "message",
      reportStatus: "completed",
      reportKind: "finding",
      sender: { id: "sub-a" },
      text: "Finding A",
      rootMessageId: "m-1",
    });
    const rep1b = sourceReport("rep-1b", "t-1", {
      event: "message",
      reportStatus: "completed",
      reportKind: "proposal",
      sender: { id: "sub-b" },
      text: "Proposal B",
      rootMessageId: "m-1",
    });
    const mainFinal1: StreamItem = {
      kind: "assistant_message",
      id: "a-final-1",
      turnId: "t-1",
      timestamp: ts,
      text: "主控合并结论 1",
    };
    const rep2Pending = sourceReport("rep-2-pending", "t-2", {
      event: "message",
      reportStatus: "blocked",
      reportKind: "confirmation",
      sender: { id: "sub-c" },
      text: "Waiting for confirmation",
      rootMessageId: "m-1",
    });
    const mainStreaming2: StreamItem = {
      kind: "assistant_message",
      id: "a-streaming-2",
      turnId: "t-2",
      timestamp: ts,
      text: "正在汇总…",
    };

    const presented = createStreamPresentation()({
      ...presentationOptions,
      display: "full",
      hideSubagentReportsInStream: true,
      tail: [prompt1, rep1a, rep1b, mainFinal1, rep2Pending],
      head: [mainStreaming2],
      transform: undefined,
      isTurnActive: true,
      activeTurnId: "t-2",
    });

    // Without authoritative server `completedReply` confirmation, never guess that a loaded
    // assistant message is a completed final reply (e.g. partial text left after interruption);
    // always fall back explicitly to the confirmed human root prompt.
    expect(
      resolveHiddenReportTimelineTarget({
        loadedReportItem: rep1a,
        report: { rootMessageId: "m-1" },
        presentation: presented,
        isTurnActive: true,
        activeTurnId: "t-2",
      }),
    ).toEqual({ kind: "user_prompt", item: prompt1 });
    expect(
      resolveHiddenReportTimelineTarget({
        loadedReportItem: rep1b,
        report: { rootMessageId: "m-1" },
        presentation: presented,
        isTurnActive: false,
        activeTurnId: null,
      }),
    ).toEqual({ kind: "user_prompt", item: prompt1 });

    // While turn t-2 is still streaming, also fall back to the confirmed rootMessageId prompt.
    expect(
      resolveHiddenReportTimelineTarget({
        loadedReportItem: rep2Pending,
        report: { rootMessageId: "m-1" },
        presentation: presented,
        isTurnActive: true,
        activeTurnId: "t-2",
      }),
    ).toEqual({ kind: "user_prompt", item: prompt1 });
  });

  it("keeps failed tools, active thoughts, and reply requests visible outside built-in Main Control summaries", () => {
    const epoch = "main-epoch";
    const userPrompt: UserMessageItem = {
      id: "prompt-1",
      kind: "user_message",
      text: "Check the current setup",
      timestamp: ts,
      turnId: "turn-1",
      timelineCursor: { epoch, seq: 1 },
    };
    const failedTool: ToolCallItem = {
      id: "tool-failed",
      kind: "tool_call",
      timestamp: ts,
      turnId: "turn-1",
      timelineCursor: { epoch, seq: 2 },
      payload: {
        source: "agent",
        data: {
          callId: "call-failed",
          name: "Read",
          provider: "codex",
          status: "failed",
          error: "read failed",
          detail: { type: "read", filePath: "/file.txt" },
        },
      },
    };
    const safeReadTool: ToolCallItem = {
      id: "tool-safe-read",
      kind: "tool_call",
      timestamp: ts,
      turnId: "turn-2",
      timelineCursor: { epoch, seq: 5 },
      payload: {
        source: "agent",
        data: {
          callId: "call-safe-read",
          name: "Read",
          provider: "codex",
          status: "completed",
          error: null,
          detail: { type: "read", filePath: "/file.txt" },
        },
      },
    };
    const safeShellTool: ToolCallItem = {
      ...safeReadTool,
      id: "tool-safe-shell",
      payload: {
        source: "agent",
        data: {
          callId: "call-safe-shell",
          name: "Shell",
          provider: "codex",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "ls", exitCode: 0 },
        },
      },
    };
    const nonZeroShellTool: ToolCallItem = {
      ...safeReadTool,
      id: "tool-bad-shell",
      payload: {
        source: "agent",
        data: {
          callId: "call-bad-shell",
          name: "Shell",
          provider: "codex",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "false", exitCode: 1 },
        },
      },
    };
    const readyThought: StreamItem = {
      kind: "thought",
      id: "thought-ready",
      text: "Done thinking",
      status: "ready",
      timestamp: ts,
    };
    const streamingThought: StreamItem = {
      kind: "thought",
      id: "thought-loading",
      text: "Still thinking",
      status: "loading",
      timestamp: ts,
    };
    const requestForReply: StreamItem = {
      kind: "assistant_message",
      id: "request-for-reply",
      text: "Please confirm we can proceed.",
      timelineCursor: { epoch, seq: 3 },
      turnId: "turn-1",
      timestamp: ts,
    };
    const closingText: StreamItem = {
      kind: "assistant_message",
      id: "closing-text",
      text: "Here are the current checks.",
      timelineCursor: { epoch, seq: 4 },
      turnId: "turn-1",
      timestamp: ts,
    };

    expect(keepsMainTimelineDetailVisible(safeReadTool)).toBe(false);
    expect(keepsMainTimelineDetailVisible(safeShellTool)).toBe(false);
    expect(keepsMainTimelineDetailVisible(readyThought)).toBe(false);
    expect(keepsMainTimelineDetailVisible(failedTool)).toBe(true);
    expect(keepsMainTimelineDetailVisible(nonZeroShellTool)).toBe(true);
    expect(keepsMainTimelineDetailVisible(streamingThought)).toBe(true);
    expect(keepsMainTimelineDetailVisible(requestForReply)).toBe(true);

    const tail: StreamItem[] = [userPrompt, failedTool, requestForReply, closingText];
    const presented = createStreamPresentation()({
      ...presentationOptions,
      display: "collapseTurns",
      tail,
      head: [],
      transform: undefined,
      keepTurnDetailVisible: keepsMainTimelineDetailVisible,
    });
    expect(presented.tail.map(({ id }) => id)).toEqual(tail.map(({ id }) => id));
  });
});

import { describe, expect, it } from "vitest";
import type { MentionCandidate } from "@getpaseo/protocol/entity-mentions";
import { i18n } from "@/i18n/i18next";
import { findActiveFileMention } from "@/utils/file-mention-autocomplete";
import {
  applyMentionSelection,
  buildAutocompleteOptions,
  resolveAutocompleteIsVisible,
  resolveFileMenu,
} from "./use-agent-autocomplete";

const ALICE: MentionCandidate = {
  contactId: "contact-alice",
  displayName: "Alice",
  channel: "team-chat",
  targetType: "person",
  pluginId: "generic-messenger",
  operator: "send_message",
  identity: "user",
  identities: ["user", "bot"],
  subtitle: "Core Platform",
  deliveryPolicy: "always_confirm",
};

const OPS_GROUP: MentionCandidate = {
  contactId: "group-ops",
  displayName: "Ops Squad",
  channel: "incident-room",
  targetType: "group",
  pluginId: "generic-messenger",
  operator: "send_message",
  identity: "bot",
  identities: ["bot"],
  subtitle: "On-call channel",
  deliveryPolicy: "group_or_external_confirm",
};

describe("useAgentAutocomplete entity mention behavior", () => {
  it("binds only an explicitly selected name and adds one space before the following text", () => {
    const candidate = { ...ALICE, displayName: "莫磊" };
    const text = "发给 @莫测试";
    const mention = findActiveFileMention({ text, cursorIndex: 5 })!;
    const selected = {
      type: "entity_mention" as const,
      id: "mention:generic-messenger:contact-alice",
      label: "@莫磊",
      icon: "person" as const,
      candidate,
      mention,
    };
    const replacements: unknown[] = [];
    const bindings: unknown[] = [];
    applyMentionSelection({
      selected,
      current: { text, slashCommand: null, fileMention: mention },
      activeFileMention: mention,
      hasLiveSnapshot: true,
      isMentionQueryFresh: true,
      setUserInput: (value, selection) => replacements.push([value, selection]),
      onSelectEntityMention: ({ range }) => bindings.push(range),
    });
    expect(replacements).toEqual([["发给 @莫磊 测试", { start: 7, end: 7 }]]);
    expect(bindings).toEqual([{ start: 3, end: 6 }]);
    expect(findActiveFileMention({ text: "a@莫磊", cursorIndex: 4 })).toBeNull();
  });

  it("keeps entity mentions prioritized closest to the composer ahead of workspace files", () => {
    const options = buildAutocompleteOptions({
      mode: "file",
      commands: [],
      pluginCommands: [],
      pluginNames: new Map(),
      isDraftContext: false,
      commandFilterQuery: "",
      activeSlashCommand: null,
      activeFileMention: { start: 0, end: 3, query: "al" },
      fileSuggestions: [
        { path: "src/alias.ts", kind: "file" },
        { path: "src/alloc", kind: "directory" },
      ],
      mentionCandidates: [ALICE, OPS_GROUP],
      matchedSourcePrefix: false,
      mentionQuery: "al",
      t: i18n.t,
    });

    // Above-input ordering places highest priority at the end of the array (closest to composer).
    expect(options.map((option) => option.id)).toEqual([
      "directory:src/alloc",
      "file:src/alias.ts",
      "mention:generic-messenger:group-ops",
      "mention:generic-messenger:contact-alice",
    ]);

    const topCandidate = options[options.length - 1]!;
    expect(topCandidate).toMatchObject({
      type: "entity_mention",
      label: "@Alice",
      icon: "person",
      description: "Core Platform",
      tag: "team-chat",
      secondaryTag: "Always confirm",
      labelMatches: [{ start: 1, length: 2 }],
    });

    const groupCandidate = options[options.length - 2]!;
    expect(groupCandidate).toMatchObject({
      type: "entity_mention",
      label: "@Ops Squad",
      icon: "group",
      description: "On-call channel",
      tag: "incident-room",
      secondaryTag: "Confirm group/external",
    });
  });

  it("shows only source candidates when matchedSourcePrefix is true", () => {
    const options = buildAutocompleteOptions({
      mode: "file",
      commands: [],
      pluginCommands: [],
      pluginNames: new Map(),
      isDraftContext: false,
      commandFilterQuery: "",
      activeSlashCommand: null,
      activeFileMention: { start: 0, end: 8, query: "chat:al" },
      fileSuggestions: [{ path: "src/alias.ts", kind: "file" }],
      mentionCandidates: [ALICE],
      matchedSourcePrefix: true,
      mentionQuery: "chat:al",
      t: i18n.t,
    });

    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({
      type: "entity_mention",
      id: "mention:generic-messenger:contact-alice",
      label: "@Alice",
      labelMatches: [{ start: 1, length: 2 }],
    });
  });

  it("allows entity mention visibility without cwd when host supports entityMentions", () => {
    expect(
      resolveAutocompleteIsVisible({
        mode: "file",
        canLoadCommands: true,
        serverId: "srv-1",
        autocompleteCwd: "",
        canSearchEntities: false,
      }),
    ).toBe(false);

    expect(
      resolveAutocompleteIsVisible({
        mode: "file",
        canLoadCommands: true,
        serverId: "srv-1",
        autocompleteCwd: "",
        canSearchEntities: true,
      }),
    ).toBe(true);
  });

  it("shows available options immediately even when the other concurrent query is loading or errored", () => {
    const entityOption = buildAutocompleteOptions({
      mode: "file",
      commands: [],
      pluginCommands: [],
      pluginNames: new Map(),
      isDraftContext: false,
      commandFilterQuery: "",
      activeSlashCommand: null,
      activeFileMention: { start: 0, end: 3, query: "al" },
      fileSuggestions: [],
      mentionCandidates: [ALICE],
      matchedSourcePrefix: false,
      mentionQuery: "al",
      t: i18n.t,
    });

    const partial = resolveFileMenu({
      options: () => entityOption,
      fileEnabled: true,
      filePending: true,
      fileLoading: true,
      fileError: new Error("directory unavailable"),
      entityEnabled: true,
      entityPending: false,
      entityLoading: false,
      entityError: null,
      t: i18n.t,
    });
    expect(partial.status).toBeNull();
    expect(partial.options).toHaveLength(1);

    const allFailed = resolveFileMenu({
      options: () => [],
      fileEnabled: true,
      filePending: false,
      fileLoading: false,
      fileError: new Error("directory unavailable"),
      entityEnabled: true,
      entityPending: false,
      entityLoading: false,
      entityError: new Error("mention search failed"),
      t: i18n.t,
    });
    expect(allFailed.status).toMatchObject({ kind: "error" });

    // During entity debounce (file disabled or empty, entity expected & loading) -> shows loading, not empty
    const debouncingEntity = resolveFileMenu({
      options: () => [],
      fileEnabled: false,
      filePending: false,
      fileLoading: false,
      fileError: null,
      entityEnabled: true,
      entityPending: true,
      entityLoading: true,
      entityError: null,
      t: i18n.t,
    });
    expect(debouncingEntity.status).toMatchObject({ kind: "loading" });
  });

  it("blocks selecting stale entity mention candidates when query changed or is not fresh", () => {
    const selectedInputs: string[] = [];
    const selectedEntities: Array<{ contactId: string; range: { start: number; end: number } }> =
      [];
    const entityOption = {
      type: "entity_mention" as const,
      id: "mention:generic-messenger:contact-alice",
      label: "@Alice",
      icon: "person" as const,
      candidate: ALICE,
      mention: { start: 0, end: 3, query: "al" },
    };

    // Not fresh (e.g. debounce/fetch in flight) -> blocked
    applyMentionSelection({
      selected: entityOption,
      current: {
        text: "@al",
        slashCommand: null,
        fileMention: { start: 0, end: 3, query: "al" },
      },
      activeFileMention: { start: 0, end: 3, query: "al" },
      hasLiveSnapshot: true,
      isMentionQueryFresh: false,
      setUserInput: (text) => selectedInputs.push(text),
      onSelectEntityMention: ({ candidate, range }) =>
        selectedEntities.push({ contactId: candidate.contactId, range }),
    });
    expect(selectedInputs).toEqual([]);
    expect(selectedEntities).toEqual([]);

    // Live input moved on from @al to @alx -> blocked
    applyMentionSelection({
      selected: entityOption,
      current: {
        text: "@alx",
        slashCommand: null,
        fileMention: { start: 0, end: 4, query: "alx" },
      },
      activeFileMention: { start: 0, end: 3, query: "al" },
      hasLiveSnapshot: true,
      isMentionQueryFresh: true,
      setUserInput: (text) => selectedInputs.push(text),
      onSelectEntityMention: ({ candidate, range }) =>
        selectedEntities.push({ contactId: candidate.contactId, range }),
    });
    expect(selectedInputs).toEqual([]);
    expect(selectedEntities).toEqual([]);

    // Fresh and matching live mention -> inserts @Alice  and binds exact range [0, 6)
    const selectedCarets: Array<{ start: number; end: number } | undefined> = [];
    applyMentionSelection({
      selected: entityOption,
      current: {
        text: "@al",
        slashCommand: null,
        fileMention: { start: 0, end: 3, query: "al" },
      },
      activeFileMention: { start: 0, end: 3, query: "al" },
      hasLiveSnapshot: true,
      isMentionQueryFresh: true,
      setUserInput: (text, selection) => {
        selectedInputs.push(text);
        selectedCarets.push(selection);
      },
      onSelectEntityMention: ({ candidate, range }) =>
        selectedEntities.push({ contactId: candidate.contactId, range }),
    });
    expect(selectedInputs).toEqual(["@Alice "]);
    expect(selectedCarets).toEqual([{ start: 7, end: 7 }]);
    expect(selectedEntities).toEqual([{ contactId: "contact-alice", range: { start: 0, end: 6 } }]);
  });
});

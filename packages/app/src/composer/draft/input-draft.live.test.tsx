/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildDecisionRecoveryScope,
  buildLegacyDecisionRecoveryDraftKey,
  flushDraftPersistStorage,
  migrateDraftToOrdinaryComposer,
  recoverPersistedDecisionDraftsForComposer,
  useDecisionRecoveryStore,
  useDraftStore,
  type RecoveredTopicReplyTarget,
} from "@/stores/draft-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { createQuoteAwareDraftStorage } from "@/stores/draft-store/quote-persistence";
import type { AttachmentMetadata, ComposerAttachment } from "@/attachments/types";
import { createWorkspaceFileAttachment } from "@/attachments/workspace-file";

const { asyncStorage, readGate, storageControls } = vi.hoisted(() => ({
  asyncStorage: new Map<string, string>(),
  readGate: { quotes: null as Promise<void> | null },
  storageControls: {
    onSetItem: null as ((key: string, value: string) => Promise<void> | void) | null,
    onGetItem: null as ((key: string) => Promise<void> | void) | null,
  },
}));

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => {
      if (key === "paseo-drafts-quotes") await readGate.quotes;
      await storageControls.onGetItem?.(key);
      return asyncStorage.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      await storageControls.onSetItem?.(key, value);
      asyncStorage.set(key, value);
    },
    removeItem: async (key: string) => {
      asyncStorage.delete(key);
    },
  },
}));

vi.mock("@/attachments/service", () => ({
  garbageCollectAttachments: async () => undefined,
}));

vi.mock("@/hooks/use-agent-form-state", () => ({
  useAgentFormState: () => ({
    selectedServerId: "host-1",
    selectedProvider: "codex",
    setProviderFromUser: () => undefined,
    selectedMode: "auto",
    setModeFromUser: () => undefined,
    selectedModel: "",
    setModelFromUser: () => undefined,
    selectedThinkingOptionId: "",
    setThinkingOptionFromUser: () => undefined,
    workingDir: "/repo",
    providerDefinitions: [{ id: "codex", label: "Codex", modes: [{ id: "auto", label: "Auto" }] }],
    providerDefinitionMap: new Map(),
    agentDefinition: undefined,
    modeOptions: [{ id: "auto", label: "Auto" }],
    availableModels: [
      {
        provider: "codex",
        id: "gpt-5.4",
        label: "gpt-5.4",
        isDefault: true,
        defaultThinkingOptionId: "high",
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High", isDefault: true },
        ],
      },
    ],
    allProviderModels: new Map([
      [
        "codex",
        [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "gpt-5.4",
            isDefault: true,
            defaultThinkingOptionId: "high",
            thinkingOptions: [
              { id: "medium", label: "Medium" },
              { id: "high", label: "High", isDefault: true },
            ],
          },
        ],
      ],
    ]),
    modelSelectorProviders: [
      {
        id: "codex",
        label: "Codex",
        modelSelection: {
          kind: "models",
          rows: [
            {
              favoriteKey: "codex:gpt-5.4",
              provider: "codex",
              providerLabel: "Codex",
              modelId: "gpt-5.4",
              modelLabel: "gpt-5.4",
              isDefault: true,
            },
          ],
        },
      },
    ],
    isAllModelsLoading: false,
    isProviderModelsRefreshing: false,
    availableThinkingOptions: [
      { id: "medium", label: "Medium" },
      { id: "high", label: "High", isDefault: true },
    ],
    isModelLoading: false,
    modelError: null,
    refreshProviderModels: () => undefined,
    setProviderAndModelFromUser: () => undefined,
    workingDirIsEmpty: false,
    persistFormPreferences: async () => undefined,
  }),
}));

const mountedRoots = new Set<Root>();
function createTestRoot(container: HTMLElement): Root {
  const root = createRoot(container);
  mountedRoots.add(root);
  return root;
}

afterEach(async () => {
  await act(async () => {
    for (const root of mountedRoots) root.unmount();
    mountedRoots.clear();
  });
});

type DraftRecordForTest = ReturnType<typeof useDraftStore.getState>["drafts"][string];

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  value: true,
  configurable: true,
});
const { useAgentInputDraft } = await import("./input-draft");

describe("useAgentInputDraft live contract", () => {
  beforeEach(() => {
    storageControls.onSetItem = null;
    storageControls.onGetItem = null;
    readGate.quotes = null;
    asyncStorage.clear();
    document.body.innerHTML = "<div id='root'></div>";
    localStorage.clear();

    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      attachmentFocusRequestByDraftKey: {},
      textReplacementRequestByDraftKey: {},
      metadataByDraftKey: {},
    });
    useDecisionRecoveryStore.setState({ byScope: {} });
  });

  it("keeps early typing and quote edits while both draft keys finish restoring", async () => {
    await flushDraftPersistStorage();
    const backing = {
      getItem: (name: string) => asyncStorage.get(name) ?? null,
      setItem: (name: string, value: string) => {
        asyncStorage.set(name, value);
      },
      removeItem: (name: string) => {
        asyncStorage.delete(name);
      },
    };
    const disk = createQuoteAwareDraftStorage(backing);
    const oldQuote = { kind: "quote", id: "old", text: "Already on disk" } as const;
    const newQuote = { kind: "quote", id: "new", text: "Added while loading" } as const;
    const removedQuote = { ...newQuote, id: "removed" };
    const record = {
      input: { text: "Old body", attachments: [oldQuote] },
      lifecycle: "active" as const,
      updatedAt: 100,
      version: 2,
    };
    await disk.setItem("paseo-drafts", {
      state: {
        drafts: {
          edited: { ...record },
          clear: { ...record },
          untouched: { ...record },
        },
      },
      version: 5,
    });
    const gate = Promise.withResolvers<void>();
    readGate.quotes = gate.promise;
    const merging = useDraftStore.persist.rehydrate();
    const editors = new Map<string, ReturnType<typeof useAgentInputDraft>>();
    function Probe({ draftKey }: { draftKey: string }) {
      editors.set(draftKey, useAgentInputDraft({ draftKey }));
      return null;
    }
    const root = createTestRoot(document.getElementById("root")!);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe draftKey="edited" />
          <Probe draftKey="clear" />
        </QueryClientProvider>,
      );
    });
    function editWhileRestoring() {
      const edited = editors.get("edited")!;
      expect(edited.isHydrated).toBe(false);
      edited.editText("New body");
      edited.setAttachments((attachments) => [...attachments, newQuote, removedQuote]);
      edited.setAttachments(removeTemporaryQuote);
      useDraftStore.getState().patchDraftMetadata({ draftKey: "edited", patch: { flag: true } });
      editors.get("clear")!.clear("abandoned");
    }
    function removeTemporaryQuote(
      attachments: ReturnType<typeof useAgentInputDraft>["attachments"],
    ) {
      return attachments.filter(
        (attachment) => attachment.kind !== "quote" || attachment.id !== removedQuote.id,
      );
    }
    await act(async () => editWhileRestoring());
    const checkpoint = flushDraftPersistStorage();

    expect(await disk.getItem("paseo-drafts")).toMatchObject({
      state: { drafts: { edited: record, clear: record, untouched: record } },
    });
    await act(async () => {
      readGate.quotes = null;
      gate.resolve();
      await merging;
    });
    await checkpoint;
    const merged = useDraftStore.getState();
    const expected = { text: "New body", attachments: [oldQuote, newQuote] };
    expect(merged.getDraftInput("edited")).toEqual(expected);
    expect(merged.metadataByDraftKey.edited).toEqual({ flag: true });
    expect(merged.getDraftInput("clear")).toBeUndefined();
    expect(merged.getDraftInput("untouched")).toEqual(record.input);
    expect(editors.get("edited")?.textReplacement).toMatchObject({
      kind: "hydrated",
      text: "New body",
    });
    expect(editors.get("edited")?.attachments).toEqual([oldQuote, newQuote]);
    expect(editors.get("clear")?.textSource.getSnapshot()).toBe("");
    const saved = await disk.getItem("paseo-drafts");
    expect(saved?.state.drafts).toEqual({
      edited: expect.objectContaining({ input: expected }),
      clear: expect.objectContaining({
        input: { text: "", attachments: [] },
        lifecycle: "abandoned",
      }),
      untouched: record,
    });
  });

  it("keeps disk drafts intact when only a metadata patch happens during restoration", async () => {
    await flushDraftPersistStorage();
    const name = "paseo-drafts";
    const checkpoint = {
      state: {
        drafts: {
          saved: {
            input: { text: "Already saved", attachments: [] },
            lifecycle: "active",
            updatedAt: 100,
            version: 1,
          },
        },
        createModalDraft: null,
      },
      version: 5,
    };
    asyncStorage.set(name, JSON.stringify(checkpoint));
    const gate = Promise.withResolvers<void>();
    readGate.quotes = gate.promise;
    const merging = useDraftStore.persist.rehydrate();
    useDraftStore.getState().patchDraftMetadata({ draftKey: "saved", patch: { flag: true } });
    const flushing = flushDraftPersistStorage();
    readGate.quotes = null;
    gate.resolve();
    await merging;
    await flushing;
    expect(useDraftStore.getState().metadataByDraftKey.saved).toEqual({ flag: true });
    expect(JSON.parse(asyncStorage.get(name)!)).toEqual(checkpoint);
  });

  it("hydrates persisted text and attachments and returns draft-mode composer state for a caller-provided key", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "attachment-1",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/1",
      createdAt: 1,
      fileName: "image.png",
      byteSize: 128,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    function Probe({ draftKey }: { draftKey: string }) {
      latest = useAgentInputDraft({
        draftKey,
        composer: {
          initialServerId: "host-1",
          isVisible: true,
          lockedWorkingDir: "/repo",
        },
      });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    let root: Root | null = createTestRoot(container);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <Probe draftKey="draft:setup" />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().composerState?.agentControls.selectedProvider).toBe("codex");
    expect(getLatest().composerState?.commandDraft).toEqual({
      status: "ready",
      config: {
        provider: "codex",
        cwd: "/repo",
        modeId: "auto",
        model: "gpt-5.4",
        thinkingOptionId: "high",
      },
    });

    const hydratedTextReplacement = getLatest().textReplacement;
    // The editor applies a retained caret to the hydrated text, so hydration announces itself.
    expect(hydratedTextReplacement.kind).toBe("hydrated");

    await act(async () => {
      getLatest().editText("hello world");
      getLatest().setAttachments([{ kind: "image", metadata: image }]);
    });

    expect(getLatest().textReplacement).toBe(hydratedTextReplacement);

    await act(async () => {
      getLatest().replaceText("replacement text");
    });

    expect(getLatest().textReplacement).not.toBe(hydratedTextReplacement);
    expect(getLatest().textReplacement.kind).toBe("replace");
    expect(getLatest().textReplacement.text).toBe("replacement text");

    await act(async () => {
      getLatest().editText("hello world");
    });

    await act(async () => {
      root!.unmount();
    });

    root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe draftKey="draft:setup" />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().textSource.getSnapshot()).toBe("hello world");
    expect(getLatest().attachments).toEqual([{ kind: "image", metadata: image }]);
  });

  it("migrates legacy image drafts to image attachments on hydration", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "legacy-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/legacy-image",
      createdAt: 10,
      fileName: "legacy.png",
      byteSize: 512,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    useDraftStore.setState({
      drafts: {
        "draft:legacy": {
          input: {
            text: "legacy text",
            images: [image],
          },
          lifecycle: "active",
          updatedAt: Date.now(),
          version: 1,
        } as unknown as DraftRecordForTest,
      },
      createModalDraft: null,
    });

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:legacy" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().textSource.getSnapshot()).toBe("legacy text");
    expect(getLatest().attachments).toEqual([{ kind: "image", metadata: image }]);
    expect(useDraftStore.getState().drafts["draft:legacy"]?.input).toEqual({
      text: "legacy text",
      attachments: [{ kind: "image", metadata: image }],
    });
  });

  it("hydrates drafts saved by old builds with cwd", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const githubIssue: ComposerAttachment = {
      kind: "github_issue",
      item: {
        kind: "issue",
        number: 42,
        title: "Unify attachments",
        url: "https://github.com/paseo/paseo/issues/42",
        state: "open",
        body: "body",
        labels: ["composer"],
      },
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    useDraftStore.setState({
      drafts: {
        "draft:new-shape": {
          input: {
            text: "new text",
            attachments: [githubIssue],
            cwd: "/persisted",
          },
          lifecycle: "active",
          updatedAt: Date.now(),
          version: 1,
        } as unknown as DraftRecordForTest,
      },
      createModalDraft: null,
    });

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:new-shape" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    expect(getLatest().textSource.getSnapshot()).toBe("new text");
    expect(getLatest().attachments).toEqual([githubIssue]);

    await act(async () => {
      root.unmount();
    });

    expect(useDraftStore.getState().drafts["draft:new-shape"]?.input).toEqual({
      text: "new text",
      attachments: [githubIssue],
      cwd: "/persisted",
    });
  });

  it("updates and persists attachments through setAttachments", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "next-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/next-image",
      createdAt: 11,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    let renders = 0;
    function Probe() {
      renders += 1;
      latest = useAgentInputDraft({ draftKey: "draft:attachments" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      getLatest().editText("with attachment");
      getLatest().setAttachments([{ kind: "image", metadata: image }]);
    });

    expect(getLatest().attachments).toEqual([{ kind: "image", metadata: image }]);
    const readPersistedInput = () => useDraftStore.getState().drafts["draft:attachments"]?.input;
    await act(async () => {
      // Web text publication occurs after paint; attachments save immediately.
      await expect.poll(readPersistedInput).toEqual({
        text: "with attachment",
        attachments: [{ kind: "image", metadata: image }],
      });
    });
    const settledRenders = renders;
    const attached = getLatest().attachments;
    const source = getLatest().textSource;
    let textNotifications = 0;
    const unsubscribe = source.subscribe(() => {
      textNotifications += 1;
    });
    await act(async () => {
      getLatest().editText("with attachment\n");
      await expect.poll(source.getSnapshot).toBe("with attachment\n");
    });
    expect(renders).toBe(settledRenders);
    expect(getLatest().attachments).toBe(attached);
    expect(getLatest().textSource).toBe(source);
    expect(textNotifications).toBe(1);
    unsubscribe();
    await act(async () => {
      root.unmount();
    });
  });

  it("attaches to an unmounted legacy draft without losing its input", async () => {
    const image: AttachmentMetadata = {
      id: "legacy-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/legacy-image",
      createdAt: 10,
    };
    useDraftStore.setState({
      drafts: {
        "draft:legacy-workspace-file": {
          input: { text: "legacy text", images: [image] },
          lifecycle: "active",
          updatedAt: Date.now(),
          version: 1,
        } as unknown as DraftRecordForTest,
      },
    });

    await useDraftStore.getState().attachWorkspaceFile({
      draftKey: "draft:legacy-workspace-file",
      attachment: createWorkspaceFileAttachment({ path: "src/app.ts" }),
    });

    expect(useDraftStore.getState().getDraftInput("draft:legacy-workspace-file")).toEqual({
      text: "legacy text",
      attachments: [
        { kind: "image", metadata: image },
        createWorkspaceFileAttachment({ path: "src/app.ts" }),
      ],
    });
  });

  it("shows text another module put in the draft while the input is retained off screen", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) throw new Error("Expected hook result");
      return latest;
    }
    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:replaced" });
      return null;
    }
    const container = document.getElementById("root");
    if (!container) throw new Error("Missing root container");
    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    const before = getLatest().textReplacement.key;

    await act(async () => {
      useDraftStore.getState().replaceDraftText({ draftKey: "draft:replaced", text: "from away" });
    });

    expect(getLatest().textReplacement).toMatchObject({ kind: "replace", text: "from away" });
    expect(getLatest().textReplacement.key).not.toBe(before);
    expect(getLatest().textSource.getSnapshot()).toBe("from away");
  });

  it("clear resets text and attachments", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const image: AttachmentMetadata = {
      id: "clear-image",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/clear-image",
      createdAt: 12,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:clear" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      getLatest().editText("queued message");
      getLatest().setAttachments([{ kind: "image", metadata: image }]);
    });

    await act(async () => {
      getLatest().clear("sent");
    });

    expect(getLatest().textSource.getSnapshot()).toBe("");
    expect(getLatest().attachments).toEqual([]);
    expect(useDraftStore.getState().drafts["draft:clear"]?.input).toEqual({
      text: "",
      attachments: [],
    });
  });

  it("clears drafts with sent and abandoned lifecycle tombstones", async () => {
    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    const sentImage: AttachmentMetadata = {
      id: "attachment-sent",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "attachments/sent",
      createdAt: 2,
    };

    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) {
        throw new Error("Expected hook result");
      }
      return latest;
    }

    function Probe() {
      latest = useAgentInputDraft({ draftKey: "draft:lifecycle" });
      return null;
    }

    const queryClient = new QueryClient();
    const container = document.getElementById("root");
    if (!container) {
      throw new Error("Missing root container");
    }

    const root = createTestRoot(container);
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Probe />
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      getLatest().editText("queued message");
      getLatest().setAttachments([{ kind: "image", metadata: sentImage }]);
    });

    await act(async () => {
      getLatest().clear("sent");
    });

    expect(getLatest().textSource.getSnapshot()).toBe("");
    expect(getLatest().attachments).toEqual([]);
    expect(useDraftStore.getState().drafts["draft:lifecycle"]).toMatchObject({
      lifecycle: "sent",
      input: { text: "", attachments: [] },
    });

    await act(async () => {
      getLatest().editText("draft again");
    });

    await act(async () => {
      getLatest().clear("abandoned");
    });

    expect(useDraftStore.getState().drafts["draft:lifecycle"]).toMatchObject({
      lifecycle: "abandoned",
      input: { text: "", attachments: [] },
    });
  });

  it("B2: preserves Web staged typing before and during async migration flush/readback along with existing and recovered attachments", async () => {
    const serverId = "srv-b2-live";
    const workspaceId = "ws-b2-live";
    const agentId = "agent-b2-live";
    const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
    const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
    const target: RecoveredTopicReplyTarget = {
      recoveryId: "rec-live-1",
      topicKey: "task:live-typing",
      taskId: "task-live-1",
      promptPreview: "Confirm rollout?",
      routeMode: "main",
      decisionContext: {
        kind: "task_blocking_question",
        question: "Proceed with canary?",
        blockingQuestionGeneration: "gen-live-1",
      },
    };
    const legacyDraftKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target,
    });
    const existingQuote = { kind: "quote" as const, id: "q-existing", text: "Existing quote" };
    const existingFile = createWorkspaceFileAttachment({ path: "src/existing.ts" });
    const recoveredQuote = { kind: "quote" as const, id: "q-recovered", text: "Recovered quote" };
    const recoveredFile = createWorkspaceFileAttachment({ path: "src/recovered.ts" });

    const backing = {
      getItem: (name: string) => asyncStorage.get(name) ?? null,
      setItem: (name: string, value: string) => {
        asyncStorage.set(name, value);
      },
      removeItem: (name: string) => {
        asyncStorage.delete(name);
      },
    };
    const disk = createQuoteAwareDraftStorage(backing);
    await disk.setItem("paseo-drafts", {
      state: {
        drafts: {
          [ordinaryDraftKey]: {
            input: { text: "Existing body", attachments: [existingQuote, existingFile] },
            lifecycle: "active",
            updatedAt: 1000,
            version: 1,
          },
          [legacyDraftKey]: {
            input: {
              text: "Recovered decision reply",
              attachments: [recoveredQuote, recoveredFile],
            },
            lifecycle: "active",
            updatedAt: 1000,
            version: 1,
          },
        },
        createModalDraft: null,
      },
      version: 5,
    });
    asyncStorage.set(
      "paseo-topic-decision-recovery",
      JSON.stringify({ state: { byScope: { [scope]: [target] } }, version: 0 }),
    );
    await useDraftStore.persist.rehydrate();
    await useDecisionRecoveryStore.persist.rehydrate();

    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) throw new Error("Expected hook result");
      return latest;
    }
    function Probe() {
      latest = useAgentInputDraft({ draftKey: ordinaryDraftKey });
      return null;
    }

    const root = createTestRoot(document.getElementById("root")!);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    await expect.poll(() => getLatest().isHydrated).toBe(true);

    // 1. User types on Web BEFORE migration starts; text stays staged in AfterPaintPublication.
    getLatest().editText("Existing body + staged before");
    expect(getLatest().textSource.peekPendingText()).toBe("Existing body + staged before");
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)?.text).toBe("Existing body");

    // 2. Gate the first persisted write so migration pauses during async flush/readback.
    const firstWriteStarted = Promise.withResolvers<void>();
    const releaseFirstWrite = Promise.withResolvers<void>();
    let gatedOnce = false;
    storageControls.onSetItem = async (key) => {
      if (key === "paseo-drafts" && !gatedOnce) {
        gatedOnce = true;
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
    };

    let migrationPromise!: ReturnType<typeof recoverPersistedDecisionDraftsForComposer>;
    await act(async () => {
      migrationPromise = recoverPersistedDecisionDraftsForComposer({
        serverId,
        workspaceId,
        agentId,
      });
      await firstWriteStarted.promise;
    });

    // 3. While async persistence is in flight, user continues typing (staged in textPublication).
    getLatest().editText("Existing body + staged before + typed during flush");
    expect(getLatest().textSource.peekPendingText()).toBe(
      "Existing body + staged before + typed during flush",
    );
    // Unconfirmed legacy recovery record must STILL be persisted on disk while in flight.
    expect(JSON.parse(asyncStorage.get("paseo-topic-decision-recovery")!)).toEqual({
      state: { byScope: { [scope]: [target] } },
      version: 0,
    });

    releaseFirstWrite.resolve();
    const result = await act(async () => migrationPromise);

    expect(result).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });
    const expectedText =
      "Existing body + staged before + typed during flush\n\nRecovered decision reply";
    const expectedAttachments = [existingQuote, existingFile, recoveredQuote, recoveredFile];
    expect(getLatest().textReplacement).toMatchObject({ kind: "replace", text: expectedText });
    expect(getLatest().textSource.getSnapshot()).toBe(expectedText);
    expect(getLatest().attachments).toEqual(expectedAttachments);

    await flushDraftPersistStorage();
    const durable = await disk.getItem("paseo-drafts");
    expect(durable?.state.drafts?.[ordinaryDraftKey]).toMatchObject({
      input: {
        text: expectedText,
        attachments: expectedAttachments,
      },
    });
    expect(useDecisionRecoveryStore.getState().byScope[scope]).toBeUndefined();
    await expect
      .poll(() => JSON.parse(asyncStorage.get("paseo-topic-decision-recovery")!).state.byScope)
      .toEqual({});
  });

  it("B2: preserves Web staged typing entered between migration commit and React replacement effect", async () => {
    const draftKey = "agent:srv-b2-gap:main";
    const existingQuote = { kind: "quote" as const, id: "q-gap-existing", text: "Keep existing" };
    const recoveredQuote = {
      kind: "quote" as const,
      id: "q-gap-recovered",
      text: "Keep recovered",
    };

    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: { text: "Base draft", attachments: [existingQuote] },
    });
    await flushDraftPersistStorage();

    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) throw new Error("Expected hook result");
      return latest;
    }
    function Probe() {
      latest = useAgentInputDraft({ draftKey });
      return null;
    }

    const root = createTestRoot(document.getElementById("root")!);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    await expect.poll(() => getLatest().isHydrated).toBe(true);

    // Stage a keystroke synchronously the moment migration bumps textReplacementRequestByDraftKey,
    // BEFORE React commits the replacement useEffect.
    let stagedInGap = false;
    const unsubscribe = useDraftStore.subscribe((state, previous) => {
      if (
        !stagedInGap &&
        (state.textReplacementRequestByDraftKey[draftKey] ?? 0) >
          (previous.textReplacementRequestByDraftKey[draftKey] ?? 0)
      ) {
        stagedInGap = true;
        getLatest().editText("Base draft + typed before effect");
      }
    });

    try {
      const migrated = await act(async () =>
        migrateDraftToOrdinaryComposer({
          targetDraftKey: draftKey,
          incoming: { text: "Recovered tail", attachments: [recoveredQuote] },
          notifyComposer: true,
        }),
      );
      expect(migrated.ok).toBe(true);
    } finally {
      unsubscribe();
    }

    expect(stagedInGap).toBe(true);
    const expectedText = "Base draft + typed before effect\n\nRecovered tail";
    expect(getLatest().textReplacement).toMatchObject({ kind: "replace", text: expectedText });
    expect(getLatest().textSource.getSnapshot()).toBe(expectedText);
    expect(getLatest().attachments).toEqual([existingQuote, recoveredQuote]);

    await flushDraftPersistStorage();
    const disk = createQuoteAwareDraftStorage({
      getItem: (name: string) => asyncStorage.get(name) ?? null,
      setItem: (name: string, value: string) => {
        asyncStorage.set(name, value);
      },
      removeItem: (name: string) => {
        asyncStorage.delete(name);
      },
    });
    const durable = await disk.getItem("paseo-drafts");
    expect(durable?.state.drafts?.[draftKey]).toMatchObject({
      input: {
        text: expectedText,
        attachments: [existingQuote, recoveredQuote],
      },
    });
  });

  it("B2: keeps live Web typing, existing attachments, and persisted recovery records intact on storage failure, then succeeds on retry", async () => {
    const serverId = "srv-b2-fail";
    const workspaceId = "ws-b2-fail";
    const agentId = "agent-b2-fail";
    const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
    const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
    const target: RecoveredTopicReplyTarget = {
      recoveryId: "rec-fail-1",
      topicKey: "task:fail-retry",
      taskId: "task-fail-1",
      promptPreview: "Need approval",
      routeMode: "main",
      decisionContext: {
        kind: "task_blocking_question",
        question: "Approve schema change?",
        blockingQuestionGeneration: "gen-fail-1",
      },
    };
    const legacyDraftKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target,
    });
    const existingQuote = { kind: "quote" as const, id: "q-fail-existing", text: "Existing quote" };
    const recoveredQuote = {
      kind: "quote" as const,
      id: "q-fail-recovered",
      text: "Recovered quote",
    };
    const recoveredFile = createWorkspaceFileAttachment({ path: "docs/retry.md" });

    const backing = {
      getItem: (name: string) => asyncStorage.get(name) ?? null,
      setItem: (name: string, value: string) => {
        asyncStorage.set(name, value);
      },
      removeItem: (name: string) => {
        asyncStorage.delete(name);
      },
    };
    const disk = createQuoteAwareDraftStorage(backing);
    await disk.setItem("paseo-drafts", {
      state: {
        drafts: {
          [ordinaryDraftKey]: {
            input: { text: "Saved original", attachments: [existingQuote] },
            lifecycle: "active",
            updatedAt: 1000,
            version: 1,
          },
          [legacyDraftKey]: {
            input: {
              text: "Recovered on retry",
              attachments: [recoveredQuote, recoveredFile],
            },
            lifecycle: "active",
            updatedAt: 1000,
            version: 1,
          },
        },
        createModalDraft: null,
      },
      version: 5,
    });
    asyncStorage.set(
      "paseo-topic-decision-recovery",
      JSON.stringify({ state: { byScope: { [scope]: [target] } }, version: 0 }),
    );
    await useDraftStore.persist.rehydrate();
    await useDecisionRecoveryStore.persist.rehydrate();

    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) throw new Error("Expected hook result");
      return latest;
    }
    function Probe() {
      latest = useAgentInputDraft({ draftKey: ordinaryDraftKey });
      return null;
    }

    const root = createTestRoot(document.getElementById("root")!);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    await expect.poll(() => getLatest().isHydrated).toBe(true);

    // User types staged text BEFORE migration fails.
    getLatest().editText("Saved original + unsaved typing");
    expect(getLatest().textSource.peekPendingText()).toBe("Saved original + unsaved typing");

    // Simulate storage failure on paseo-drafts while user types one more staged keystroke.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let typedDuringFailure = false;
    storageControls.onSetItem = async (key) => {
      if (key === "paseo-drafts") {
        if (!typedDuringFailure) {
          typedDuringFailure = true;
          getLatest().editText("Saved original + unsaved typing + during failure");
        }
        throw new Error("Simulated storage quota failure");
      }
    };

    try {
      const failed = await act(async () =>
        recoverPersistedDecisionDraftsForComposer({ serverId, workspaceId, agentId }),
      );
      expect(failed).toEqual({ recoveredCount: 0, remainingCount: 1, failed: true });
    } finally {
      warnSpy.mockRestore();
    }

    // Wait for Web AfterPaintPublication to publish the live typing onto the rolled-back draft.
    await expect
      .poll(() => getLatest().textSource.getSnapshot())
      .toBe("Saved original + unsaved typing + during failure");
    expect(getLatest().attachments).toEqual([existingQuote]);

    // Read back persisted recovery records AND legacy recovery draft directly from storage:
    // unconfirmed sources MUST remain untouched on disk!
    const persistedRecovery = JSON.parse(asyncStorage.get("paseo-topic-decision-recovery")!);
    expect(persistedRecovery).toEqual({
      state: { byScope: { [scope]: [target] } },
      version: 0,
    });
    const persistedDraftsOnFailure = await disk.getItem("paseo-drafts");
    expect(persistedDraftsOnFailure?.state.drafts?.[legacyDraftKey]).toMatchObject({
      input: {
        text: "Recovered on retry",
        attachments: [recoveredQuote, recoveredFile],
      },
    });
    expect(useDecisionRecoveryStore.getState().byScope[scope]).toEqual([target]);

    // Storage recovers -> retry succeeds cleanly with all live edits + recovered draft intact.
    storageControls.onSetItem = null;
    const retried = await act(async () =>
      recoverPersistedDecisionDraftsForComposer({ serverId, workspaceId, agentId }),
    );
    expect(retried).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });

    const expectedMergedText =
      "Saved original + unsaved typing + during failure\n\nRecovered on retry";
    const expectedMergedAttachments = [existingQuote, recoveredQuote, recoveredFile];
    expect(getLatest().textReplacement).toMatchObject({
      kind: "replace",
      text: expectedMergedText,
    });
    expect(getLatest().textSource.getSnapshot()).toBe(expectedMergedText);
    expect(getLatest().attachments).toEqual(expectedMergedAttachments);

    await flushDraftPersistStorage();
    const persistedAfterRetry = await disk.getItem("paseo-drafts");
    expect(persistedAfterRetry?.state.drafts?.[ordinaryDraftKey]).toMatchObject({
      input: {
        text: expectedMergedText,
        attachments: expectedMergedAttachments,
      },
    });
    await expect
      .poll(() => JSON.parse(asyncStorage.get("paseo-topic-decision-recovery")!).state.byScope)
      .toEqual({});
  });

  it("B2: keeps unconfirmed migration attachments out of store across a readback barrier when Web typing publishes to store and user edits attachments before readback fails, then retries cleanly", async () => {
    const serverId = "srv-b2-barrier";
    const workspaceId = "ws-b2-barrier";
    const agentId = "agent-b2-barrier";
    const ordinaryDraftKey = buildDraftStoreKey({ serverId, agentId });
    const scope = buildDecisionRecoveryScope(serverId, workspaceId, agentId);
    const target: RecoveredTopicReplyTarget = {
      recoveryId: "rec-barrier-1",
      topicKey: "task:barrier-readback",
      taskId: "task-barrier-1",
      promptPreview: "Verify readback barrier",
      routeMode: "main",
      decisionContext: {
        kind: "task_blocking_question",
        question: "Confirm safe rollback?",
        blockingQuestionGeneration: "gen-barrier-1",
      },
    };
    const legacyDraftKey = buildLegacyDecisionRecoveryDraftKey({
      serverId,
      workspaceId,
      agentId,
      target,
    });
    const keepQuote = { kind: "quote" as const, id: "q-barrier-keep", text: "Keep original quote" };
    const deletedByUserFile = createWorkspaceFileAttachment({ path: "src/deleted-by-user.ts" });
    const userAddedFile = createWorkspaceFileAttachment({ path: "src/added-by-user.ts" });
    const migratedQuote = {
      kind: "quote" as const,
      id: "q-barrier-migrated",
      text: "Migrated only quote",
    };
    const migratedFile = createWorkspaceFileAttachment({ path: "src/migrated-only.ts" });

    const backing = {
      getItem: (name: string) => asyncStorage.get(name) ?? null,
      setItem: (name: string, value: string) => {
        asyncStorage.set(name, value);
      },
      removeItem: (name: string) => {
        asyncStorage.delete(name);
      },
    };
    const disk = createQuoteAwareDraftStorage(backing);
    await disk.setItem("paseo-drafts", {
      state: {
        drafts: {
          [ordinaryDraftKey]: {
            input: { text: "Original", attachments: [keepQuote, deletedByUserFile] },
            lifecycle: "active",
            updatedAt: 1000,
            version: 1,
          },
          [legacyDraftKey]: {
            input: {
              text: "Recovered answer",
              attachments: [migratedQuote, migratedFile],
            },
            lifecycle: "active",
            updatedAt: 1000,
            version: 1,
          },
        },
        createModalDraft: null,
      },
      version: 5,
    });
    asyncStorage.set(
      "paseo-topic-decision-recovery",
      JSON.stringify({ state: { byScope: { [scope]: [target] } }, version: 0 }),
    );
    await useDraftStore.persist.rehydrate();
    await useDecisionRecoveryStore.persist.rehydrate();

    let latest: ReturnType<typeof useAgentInputDraft> | null = null;
    function getLatest(): ReturnType<typeof useAgentInputDraft> {
      if (!latest) throw new Error("Expected hook result");
      return latest;
    }
    function Probe() {
      latest = useAgentInputDraft({ draftKey: ordinaryDraftKey });
      return null;
    }

    const root = createTestRoot(document.getElementById("root")!);
    await act(async () => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <Probe />
        </QueryClientProvider>,
      );
    });
    await expect.poll(() => getLatest().isHydrated).toBe(true);
    const initialStoreRecord = useDraftStore.getState().drafts[ordinaryDraftKey];

    // Pause at the durable readback step AFTER the candidate write finishes on paseo-drafts.
    const readbackReached = Promise.withResolvers<void>();
    const releaseReadback = Promise.withResolvers<void>();
    let candidateWritten = false;
    let barrierArmed = true;
    storageControls.onSetItem = (key, value) => {
      if (key === "paseo-drafts" && value.includes("Recovered answer")) {
        candidateWritten = true;
      }
    };
    storageControls.onGetItem = async (key) => {
      if (key === "paseo-drafts" && candidateWritten && barrierArmed) {
        barrierArmed = false;
        readbackReached.resolve();
        await releaseReadback.promise;
        throw new Error("Simulated readback failure after user published to store");
      }
    };

    const migrationPromise = recoverPersistedDecisionDraftsForComposer({
      serverId,
      workspaceId,
      agentId,
    });
    await readbackReached.promise;

    // While paused at the readback barrier, unconfirmed migration content must NOT be exposed in
    // live store state.
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Original",
      attachments: [keepQuote, deletedByUserFile],
    });

    // User types new text on Web and waits for AfterPaintPublication to genuinely publish into
    // useDraftStore (replacing the DraftRecord object), and concurrently deletes one original
    // attachment while adding a new attachment.
    const readOrdinaryText = () => useDraftStore.getState().getDraftInput(ordinaryDraftKey)?.text;
    await act(async () => {
      getLatest().editText("Original + published to store");
      await expect.poll(readOrdinaryText).toBe("Original + published to store");
      getLatest().setAttachments([keepQuote, userAddedFile]);
    });
    expect(useDraftStore.getState().drafts[ordinaryDraftKey]).not.toBe(initialStoreRecord);
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Original + published to store",
      attachments: [keepQuote, userAddedFile],
    });

    // Release the readback barrier so durable readback fails.
    releaseReadback.resolve();
    const failed = await act(async () => migrationPromise);
    expect(failed).toEqual({ recoveredCount: 0, remainingCount: 1, failed: true });

    // Migration-only attachments are absent; kept original attachment, user's published text, and
    // newly added attachment are all preserved; user's deleted attachment is NOT resurrected.
    expect(getLatest().textSource.getSnapshot()).toBe("Original + published to store");
    expect(getLatest().attachments).toEqual([keepQuote, userAddedFile]);
    expect(useDraftStore.getState().getDraftInput(ordinaryDraftKey)).toEqual({
      text: "Original + published to store",
      attachments: [keepQuote, userAddedFile],
    });

    // Durable checkpoint on disk is restored to user's live draft (no leaked migration attachments),
    // while source recovery records and legacy draft remain durably readable on disk.
    storageControls.onSetItem = null;
    storageControls.onGetItem = null;
    await flushDraftPersistStorage();
    const diskAfterFail = await disk.getItem("paseo-drafts");
    expect(diskAfterFail?.state.drafts?.[ordinaryDraftKey]).toMatchObject({
      input: {
        text: "Original + published to store",
        attachments: [keepQuote, userAddedFile],
      },
    });
    expect(diskAfterFail?.state.drafts?.[legacyDraftKey]).toMatchObject({
      input: {
        text: "Recovered answer",
        attachments: [migratedQuote, migratedFile],
      },
    });
    expect(JSON.parse(asyncStorage.get("paseo-topic-decision-recovery")!)).toEqual({
      state: { byScope: { [scope]: [target] } },
      version: 0,
    });

    // Retry succeeds cleanly without duplicating text or attachments and without resurrecting the
    // deleted original attachment.
    const retried = await act(async () =>
      recoverPersistedDecisionDraftsForComposer({ serverId, workspaceId, agentId }),
    );
    expect(retried).toEqual({ recoveredCount: 1, remainingCount: 0, failed: false });

    const expectedText = "Original + published to store\n\nRecovered answer";
    const expectedAttachments = [keepQuote, userAddedFile, migratedQuote, migratedFile];
    expect(getLatest().textReplacement).toMatchObject({ kind: "replace", text: expectedText });
    expect(getLatest().textSource.getSnapshot()).toBe(expectedText);
    expect(getLatest().attachments).toEqual(expectedAttachments);

    await flushDraftPersistStorage();
    const diskAfterRetry = await disk.getItem("paseo-drafts");
    expect(diskAfterRetry?.state.drafts?.[ordinaryDraftKey]).toMatchObject({
      input: {
        text: expectedText,
        attachments: expectedAttachments,
      },
    });
    await expect
      .poll(() => JSON.parse(asyncStorage.get("paseo-topic-decision-recovery")!).state.byScope)
      .toEqual({});
  });
});

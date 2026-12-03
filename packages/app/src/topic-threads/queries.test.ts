/** @vitest-environment jsdom */
import AsyncStorage from "@react-native-async-storage/async-storage";
import type {
  TopicAnchorSummary,
  TopicDelegationSummary,
  TopicThreadEntry,
  WorkspaceTopicListEntriesResponse,
  WorkspaceTopicReplyResponse,
} from "@getpaseo/protocol/messages";
import {
  buildSubagentReportScopeKey,
  useSubagentReportsStore,
} from "@/agent-stream/subagent-reports/store";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type PropsWithChildren } from "react";
import { expect, test, vi } from "vitest";
import {
  applyTopicAnchorToCache,
  applyTopicThreadEntryToCache,
  replyToWorkspaceTopic,
  useWorkspaceTopicEntries,
  workspaceTopicAnchorsQueryKey,
  workspaceTopicEntriesQueryKey,
} from "./queries";

const list = vi.hoisted(() => vi.fn());
const reply = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getSnapshot: () => ({
      connectionStatus: "online",
      client: { listWorkspaceTopicEntries: list, replyWorkspaceTopic: reply },
    }),
  }),
  useHostRuntimeConnectionStatuses: (ids: string[]) => new Map(ids.map((id) => [id, "online"])),
}));
vi.mock("@/runtime/host-features", () => ({ useHostFeature: () => true }));
vi.mock("@/hooks/use-app-visible", () => ({ useAppVisible: () => true }));

const serverId = "host";
const workspaceId = "workspace";
const mainAgentId = "main";
const updatedAt = "2026-11-26T12:00:00.000Z";
const later = "2026-11-26T12:00:00.001Z";
const queryKey = workspaceTopicAnchorsQueryKey(serverId, workspaceId, mainAgentId);
const entriesKey = workspaceTopicEntriesQueryKey(serverId, workspaceId, mainAgentId);
const scope = { workspaceId, mainAgentId };
const intentKey = "subagent-report-topic-reply-intents";

function entry(entryId: string, seq: number, status: TopicThreadEntry["status"]): TopicThreadEntry {
  return {
    ...scope,
    entryId,
    seq,
    topicKey: "msg:root",
    rootMessageId: "root",
    routedAgentId: mainAgentId,
    sourceMessageId: entryId,
    role: "user_followup",
    status,
    text: entryId,
    createdAt: updatedAt,
    updatedAt,
  };
}

function pushEntry(queryClient: QueryClient, update: TopicThreadEntry) {
  applyTopicThreadEntryToCache(queryClient, serverId, { ...scope, entry: update });
}

function listResult(entries: TopicThreadEntry[]): WorkspaceTopicListEntriesResponse["payload"] {
  return { requestId: "list", workspaceId, entries, error: null };
}

function renderEntries(queryClient: QueryClient) {
  return renderHook(() => useWorkspaceTopicEntries(serverId, workspaceId, mainAgentId, true), {
    wrapper: ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
}

function delegation(messageId: string, status: TopicDelegationSummary["status"]) {
  return { messageId, status, serverId, agentId: "child", updatedAt };
}

function anchor(delegations: TopicDelegationSummary[]): TopicAnchorSummary {
  return {
    workspaceId,
    mainAgentId,
    topicKey: "msg:root",
    rootMessageId: "root",
    rootPromptText: "Review the draft",
    createdAt: updatedAt,
    updatedAt,
    delegations,
  };
}

function startFetch(initial: TopicAnchorSummary) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(queryKey, [initial]);
  const snapshot = Promise.withResolvers<WorkspaceTopicListEntriesResponse["payload"]>();
  list.mockReset();
  list.mockReturnValueOnce(snapshot.promise);
  const view = renderHook(
    () => useWorkspaceTopicEntries(serverId, workspaceId, mainAgentId, true),
    {
      wrapper: ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    },
  );
  return {
    push: (update: TopicAnchorSummary) =>
      applyTopicAnchorToCache(queryClient, serverId, { workspaceId, mainAgentId, anchor: update }),
    resolve: (fetched: TopicAnchorSummary) =>
      snapshot.resolve({ ...listResult([]), anchors: [fetched] }),
    view,
  };
}

test("a reconnect snapshot replaces cached running status with interruption at the same timestamp", async () => {
  const { resolve, view } = startFetch(anchor([delegation("first", "running")]));
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  resolve(anchor([delegation("first", "interrupted")]));
  await waitFor(() =>
    expect(view.result.current.anchors[0]?.delegations).toEqual([
      delegation("first", "interrupted"),
    ]),
  );
  view.unmount();
});

test("a reconnect keeps only dispatch changes received during the fetch and preserves ordinary anchor metadata", async () => {
  const running = anchor([delegation("first", "running"), delegation("second", "running")]);
  const { resolve, push, view } = startFetch(running);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  const completed = { ...delegation("second", "completed"), reportIds: ["report"] };
  push(anchor([delegation("first", "running"), completed]));
  push({
    ...running,
    updatedAt: "2026-11-26T12:00:00.001Z",
    title: "Updated title",
    delegations: undefined,
  });
  await waitFor(() =>
    expect(view.result.current.anchors[0]?.delegations).toEqual([
      delegation("first", "running"),
      completed,
    ]),
  );
  resolve(anchor([delegation("first", "interrupted"), delegation("second", "interrupted")]));
  await waitFor(() =>
    expect(view.result.current.anchors[0]).toMatchObject({
      title: "Updated title",
      delegations: [delegation("first", "interrupted"), completed],
    }),
  );
  view.unmount();
});

test("a stale list and a late reply receipt keep the completed entry and its image", async () => {
  const queryClient = new QueryClient();
  const first = entry("first", 1, "queued");
  const second = entry("second", 2, "queued");
  const running = { ...second, status: "running" as const };
  const image = { id: "uploaded-1", fileName: "diagram.png", mimeType: "image/png", size: 5 };
  const completed = { ...first, updatedAt: later, status: "completed" as const };
  const snapshot = Promise.withResolvers<WorkspaceTopicListEntriesResponse["payload"]>();
  const receipt = Promise.withResolvers<WorkspaceTopicReplyResponse["payload"]>();
  list.mockReset().mockReturnValueOnce(snapshot.promise);
  reply.mockReset().mockReturnValueOnce(receipt.promise);
  queryClient.setQueryData(entriesKey, [first, second]);
  const view = renderEntries(queryClient);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
  const send = replyToWorkspaceTopic({
    ...scope,
    queryClient,
    serverId,
    topicKey: first.topicKey,
    clientMessageId: first.entryId,
    text: first.text,
  });

  act(() => {
    pushEntry(queryClient, { ...first, imageAttachments: [image] });
    pushEntry(queryClient, completed);
  });
  snapshot.resolve(listResult([first, running]));
  const expected = [{ ...completed, imageAttachments: [image] }, running];
  await waitFor(() => expect(view.result.current.entries).toEqual(expected));

  await act(async () => {
    receipt.resolve({
      requestId: "reply",
      workspaceId,
      topicKey: first.topicKey,
      routedTo: "main",
      targetAgentId: mainAgentId,
      entry: { ...first, updatedAt: later },
      error: null,
    });
    await send;
  });
  expect(queryClient.getQueryData(entriesKey)).toEqual(expected);
  view.unmount();
});

test("a list keeps an entry pushed after its response and still removes old entries absent from history", async () => {
  const queryClient = new QueryClient();
  const removed = entry("removed", 1, "completed");
  const recent = entry("recent", 2, "queued");
  const newlyPushed = entry("new", 3, "queued");
  const snapshot = Promise.withResolvers<WorkspaceTopicListEntriesResponse["payload"]>();
  list.mockReset().mockReturnValueOnce(snapshot.promise);
  queryClient.setQueryData(entriesKey, [removed]);
  const view = renderEntries(queryClient);
  await waitFor(() => expect(list).toHaveBeenCalledTimes(1));

  const response = listResult([recent]);
  // Reading the response's entries queues the push as the query returns, just
  // before TanStack commits the resolved promise to its cache.
  Object.defineProperty(response, "entries", {
    get() {
      queueMicrotask(() => pushEntry(queryClient, newlyPushed));
      return [recent];
    },
  });
  snapshot.resolve(response);
  await waitFor(() => expect(view.result.current.entries).toEqual([recent, newlyPushed]));

  list.mockResolvedValueOnce(listResult([recent]));
  await act(async () => {
    await view.result.current.refetch();
  });
  expect(queryClient.getQueryData(entriesKey)).toEqual([recent]);
  await waitFor(() => expect(view.result.current.entries).toEqual([recent]));
  view.unmount();
});

test("a newer recovery can return a pending entry to queued and a retry keeps its separate identity", async () => {
  const queryClient = new QueryClient();
  const running = entry("first", 1, "running");
  const recovered = { ...running, status: "queued" as const, updatedAt: later };
  const failed = { ...recovered, status: "error" as const, retryable: true };
  const retry = entry("retry", 2, "queued");
  const consumed = { ...failed, retryable: false };

  pushEntry(queryClient, running);
  pushEntry(queryClient, recovered);
  expect(queryClient.getQueryData(entriesKey)).toEqual([recovered]);
  pushEntry(queryClient, failed);
  pushEntry(queryClient, recovered);
  pushEntry(queryClient, consumed);
  pushEntry(queryClient, retry);
  expect(queryClient.getQueryData(entriesKey)).toEqual([consumed, retry]);

  const retryableAgain = { ...consumed, retryable: true };
  list.mockReset().mockResolvedValueOnce(listResult([retryableAgain, retry]));
  const view = renderEntries(queryClient);
  await waitFor(() => expect(view.result.current.entries).toEqual([retryableAgain, retry]));
  view.unmount();
});

function replyReceipt(saved: TopicThreadEntry, error: string | null = null) {
  return {
    requestId: "test-receipt",
    workspaceId,
    topicKey: "msg:root",
    routedTo: "main",
    targetAgentId: mainAgentId,
    entry: saved,
    error,
  } satisfies WorkspaceTopicReplyResponse["payload"];
}

test("a report reply waits for the binding write and a failed write sends nothing", async ({
  onTestFinished,
}) => {
  const queryClient = new QueryClient();
  const saved = entry("write-failure", 1, "running");
  const reportReply = {
    reportId: "stream:write-failure",
    reportScopeKey: buildSubagentReportScopeKey({ ...scope, serverId }),
  };
  const request = {
    ...scope,
    queryClient,
    serverId,
    topicKey: saved.topicKey,
    clientMessageId: saved.sourceMessageId,
    text: saved.text,
    reportReply,
  };
  const setItem = AsyncStorage.setItem;
  const writeStarted = Promise.withResolvers<void>();
  const finishWrite = Promise.withResolvers<void>();
  const write = vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (key, value) => {
    if (key === intentKey) {
      writeStarted.resolve();
      await finishWrite.promise;
    }
    return setItem(key, value);
  });
  onTestFinished(() => write.mockRestore());
  reply.mockReset();
  const sending = replyToWorkspaceTopic(request);
  const rejected = expect(sending).rejects.toThrow("storage write failed");
  await writeStarted.promise;
  expect(reply).not.toHaveBeenCalled();
  finishWrite.reject(new Error("storage write failed"));
  await rejected;
  expect(reply).not.toHaveBeenCalled();

  write.mockRestore();
  reply.mockImplementationOnce(async () => {
    const pending = JSON.parse((await AsyncStorage.getItem(intentKey)) ?? "[]");
    expect(pending).toContainEqual(expect.objectContaining(reportReply));
    return replyReceipt(saved);
  });
  await expect(replyToWorkspaceTopic(request)).resolves.toEqual(replyReceipt(saved));
  expect(reply).toHaveBeenCalledTimes(1);
});

test("a full intent store blocks a new binding and allows ordinary replies and retries", async ({
  onTestFinished,
}) => {
  const queryClient = new QueryClient();
  const saved = entry("capacity-reply", 1, "running");
  const address = { ...scope, serverId, topicKey: saved.topicKey, text: saved.text };
  const reportScopeKey = buildSubagentReportScopeKey(address);
  const original = await AsyncStorage.getItem(intentKey);
  onTestFinished(() =>
    original === null
      ? AsyncStorage.removeItem(intentKey)
      : AsyncStorage.setItem(intentKey, original),
  );
  const full = JSON.stringify(
    Array.from({ length: 400 }, (_, index) => ({
      ...address,
      clientMessageId: `pending-${index}`,
      reportId: `stream:pending-${index}`,
      reportScopeKey,
      ...(index === 0 ? { failedEntryId: "bound-failure" } : {}),
    })),
  );
  await AsyncStorage.setItem(intentKey, full);
  const request = { ...address, queryClient, clientMessageId: saved.sourceMessageId };
  reply.mockReset().mockResolvedValue(replyReceipt(saved));
  await expect(
    replyToWorkspaceTopic({
      ...request,
      reportReply: { reportScopeKey, reportId: "stream:extra" },
    }),
  ).rejects.toThrow(/too many pending/i);
  await expect(
    replyToWorkspaceTopic({ ...request, retryOfEntryId: "bound-failure" }),
  ).rejects.toThrow(/too many pending/i);
  expect(reply).not.toHaveBeenCalled();

  await expect(replyToWorkspaceTopic(request)).resolves.toEqual(replyReceipt(saved));
  await expect(
    replyToWorkspaceTopic({ ...request, retryOfEntryId: "unbound-failure" }),
  ).resolves.toEqual(replyReceipt(saved));
  expect(reply).toHaveBeenCalledTimes(2);
  expect(await AsyncStorage.getItem(intentKey)).toBe(full);
});

test.for([true, false])(
  "a retry saves its binding before sending (failed entry ID persisted: %s)",
  async (persistFailedEntry, { onTestFinished }) => {
    const queryClient = new QueryClient();
    const failed = entry(`storage-failure-${persistFailedEntry}`, 1, "error");
    const request = {
      ...scope,
      queryClient,
      serverId,
      topicKey: failed.topicKey,
      text: failed.text,
    };
    const reportReply = {
      reportScopeKey: buildSubagentReportScopeKey(request),
      reportId: `stream:retry-write-${persistFailedEntry}`,
    };
    const setItem = AsyncStorage.setItem;
    let rejectWrite = false;
    const write = vi.spyOn(AsyncStorage, "setItem").mockImplementation(async (key, value) => {
      if (key === intentKey && rejectWrite) throw new Error("storage write failed");
      return setItem(key, value);
    });
    onTestFinished(() => write.mockRestore());
    reply.mockReset().mockImplementationOnce(async () => {
      rejectWrite = !persistFailedEntry;
      return replyReceipt(failed);
    });
    // Failure to record the receipt locally must not replace the host response.
    await expect(
      replyToWorkspaceTopic({ ...request, clientMessageId: failed.sourceMessageId, reportReply }),
    ).resolves.toEqual(replyReceipt(failed));
    expect(queryClient.getQueryData(entriesKey)).toEqual([failed]);
    const retry = { ...entry(`retry-${persistFailedEntry}`, 2, "running"), text: failed.text };
    const retryRequest = {
      ...request,
      // The persisted ID also works with a fresh cache.
      queryClient: persistFailedEntry ? new QueryClient() : queryClient,
      clientMessageId: retry.sourceMessageId,
      retryOfEntryId: failed.entryId,
    };
    rejectWrite = true;
    await expect(replyToWorkspaceTopic(retryRequest)).rejects.toThrow("storage write failed");
    expect(reply).toHaveBeenCalledTimes(1);

    rejectWrite = false;
    reply.mockResolvedValueOnce(replyReceipt(retry));
    await expect(replyToWorkspaceTopic(retryRequest)).resolves.toEqual(replyReceipt(retry));
    expect(reply).toHaveBeenCalledTimes(2);
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[reportReply.reportScopeKey]?.[
        reportReply.reportId
      ],
    ).toBe(true);
  },
);

test("a fresh topic query confirms a report reply saved before its response was lost", async () => {
  const reportScopeKey = buildSubagentReportScopeKey({ ...scope, serverId });
  const reportId = "stream:report-before-disconnect";
  const saved = entry("lost-response", 1, "completed");
  reply.mockReset().mockRejectedValueOnce(new Error("connection closed"));
  await expect(
    replyToWorkspaceTopic({
      ...scope,
      queryClient: new QueryClient(),
      serverId,
      topicKey: saved.topicKey,
      clientMessageId: saved.sourceMessageId,
      text: saved.text,
      reportReply: { reportId, reportScopeKey },
    }),
  ).rejects.toThrow("connection closed");
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[reportScopeKey]?.[reportId],
  ).toBeUndefined();

  // A fresh query has no optimistic entry or receipt from the failed request.
  list.mockReset().mockResolvedValueOnce(
    listResult([
      { ...saved, entryId: "ordinary", sourceMessageId: "ordinary" },
      { ...saved, status: "queued" },
    ]),
  );
  const view = renderEntries(new QueryClient());
  await waitFor(() => expect(view.result.current.entries).toHaveLength(2));
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[reportScopeKey]?.[reportId],
  ).toBeUndefined();

  list.mockResolvedValueOnce(listResult([saved]));
  await act(async () => {
    await view.result.current.refetch();
  });
  await waitFor(() =>
    expect(
      useSubagentReportsStore.getState().resolvedReportIdsByScope[reportScopeKey]?.[reportId],
    ).toBe(true),
  );
  view.unmount();
});

test("a confirmed failed row transfers its report relationship to an explicit successful retry", async () => {
  const queryClient = new QueryClient();
  const reportScopeKey = buildSubagentReportScopeKey({ ...scope, serverId });
  const reportId = "stream:report-before-retry";
  const failed = { ...entry("failed-row", 1, "error"), retryable: true };
  const request = { ...scope, queryClient, serverId, topicKey: failed.topicKey, text: failed.text };
  reply.mockReset().mockResolvedValueOnce(replyReceipt(failed));
  await replyToWorkspaceTopic({
    ...request,
    clientMessageId: failed.sourceMessageId,
    reportReply: { reportId, reportScopeKey },
  });
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[reportScopeKey]?.[reportId],
  ).toBeUndefined();

  const successful = { ...entry("retry-entry", 2, "running"), text: failed.text };
  reply.mockResolvedValueOnce(replyReceipt(successful, "request rejected"));
  await expect(
    replyToWorkspaceTopic({
      ...request,
      retryOfEntryId: failed.entryId,
      clientMessageId: successful.sourceMessageId,
    }),
  ).rejects.toThrow("request rejected");
  expect(queryClient.getQueryData(entriesKey)).toEqual([failed]);
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[reportScopeKey]?.[reportId],
  ).toBeUndefined();

  reply.mockResolvedValueOnce(replyReceipt(successful));
  await replyToWorkspaceTopic({
    ...request,
    retryOfEntryId: failed.entryId,
    clientMessageId: successful.sourceMessageId,
  });
  expect(
    useSubagentReportsStore.getState().resolvedReportIdsByScope[reportScopeKey]?.[reportId],
  ).toBe(true);
  expect(reply).toHaveBeenLastCalledWith(
    expect.objectContaining({
      retryOfEntryId: failed.entryId,
      clientMessageId: successful.sourceMessageId,
      text: failed.text,
    }),
  );
});

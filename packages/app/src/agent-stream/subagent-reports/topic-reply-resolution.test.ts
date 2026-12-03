import type { TopicThreadEntry } from "@getpaseo/protocol/messages";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { buildSubagentReportScopeKey, createSubagentReportsStore } from "./store";
import { createTopicReplyResolution } from "./topic-reply-resolution";

const intentKey = "subagent-report-topic-reply-intents";

test("the persisted capacity preserves every existing relationship and the queue recovers", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "topic-reply-resolution-"));
  onTestFinished(() => rm(directory, { recursive: true }));
  const storage = {
    async getItem(key: string) {
      try {
        return await readFile(join(directory, key), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async setItem(key: string, value: string) {
      const file = join(directory, key);
      await writeFile(file + ".tmp", value);
      await rename(file + ".tmp", file);
    },
    removeItem: (key: string) => rm(join(directory, key), { force: true }),
  };
  const reportStore = createSubagentReportsStore(storage);
  await reportStore.persist.rehydrate();
  const replies = createTopicReplyResolution(storage, reportStore);
  const source = { serverId: "host", workspaceId: "workspace", mainAgentId: "main" };
  const intent = {
    ...source,
    topicKey: "msg:root",
    reportScopeKey: buildSubagentReportScopeKey(source),
    reportId: "stream:report",
    text: "Proceed",
  };
  const first = { ...intent, clientMessageId: "first" };
  const blocked = { ...intent, clientMessageId: "blocked" };
  const file = join(directory, intentKey);

  // A directory at the file path makes real filesystem writes fail.
  const blockedPath = file + ".tmp";
  await mkdir(blockedPath);
  const failed = replies.remember(first);
  await expect(failed).rejects.toMatchObject({ code: "EISDIR" });
  await rm(blockedPath, { recursive: true });
  await replies.remember(first);

  await Promise.all(
    Array.from({ length: 399 }, (_, index) =>
      replies.remember({ ...intent, clientMessageId: `pending-${index}` }),
    ),
  );
  const full = await readFile(file, "utf8");
  expect(JSON.parse(full)).toHaveLength(400);
  const overflow = replies.remember(blocked);
  const duplicate = replies.remember(first);
  await expect(overflow).rejects.toThrow(/too many pending/i);
  await expect(duplicate).resolves.toBeUndefined();
  expect(await readFile(file, "utf8")).toBe(full);
});

test("a reloaded relationship accepts only the exact persisted follow-up and keeps the resolution across reloads", async () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: async (key: string) => {
      data.delete(key);
    },
  };
  const source = { serverId: "host", workspaceId: "workspace", mainAgentId: "main" };
  const address = {
    ...source,
    topicKey: "msg:root",
    rootMessageId: "root",
    clientMessageId: "client-id",
    text: "Proceed with the report",
  };
  const reportScopeKey = buildSubagentReportScopeKey(source);
  const reportId = "stream:report-response-lost";
  const originalStore = createSubagentReportsStore(storage);
  await originalStore.persist.rehydrate();
  await createTopicReplyResolution(storage, originalStore).remember({
    ...address,
    reportScopeKey,
    reportId,
  });

  const afterReload = createSubagentReportsStore(storage);
  await afterReload.persist.rehydrate();
  const replies = createTopicReplyResolution(storage, afterReload);
  const saved = {
    workspaceId: source.workspaceId,
    mainAgentId: source.mainAgentId,
    topicKey: "task:bound",
    rootMessageId: "root",
    taskId: "bound",
    routedAgentId: source.mainAgentId,
    entryId: "saved-entry",
    sourceMessageId: address.clientMessageId,
    text: address.text,
    role: "user_followup",
    status: "completed",
    seq: 1,
    createdAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:00:00.000Z",
  } satisfies TopicThreadEntry;
  const mismatches: Partial<TopicThreadEntry>[] = [
    { workspaceId: "other-workspace" },
    { mainAgentId: "other-main" },
    { topicKey: "task:other" },
    { rootMessageId: "other-root" },
    { sourceMessageId: "wrong-client-id" },
    { text: "different body" },
    { role: "agent_reply" },
    { status: "queued" },
    { status: "error" },
  ];
  for (const mismatch of mismatches) {
    await replies.observe(source, [{ ...saved, ...mismatch }]);
    expect(afterReload.getState().resolvedReportIdsByScope[reportScopeKey]).toBeUndefined();
  }
  await replies.observe({ ...source, serverId: "other-host" }, [saved]);
  expect(afterReload.getState().resolvedReportIdsByScope[reportScopeKey]).toBeUndefined();

  await replies.observe(source, [saved]);
  const reloadedResolution = createSubagentReportsStore(storage);
  await reloadedResolution.persist.rehydrate();
  expect(reloadedResolution.getState().resolvedReportIdsByScope[reportScopeKey]).toEqual({
    [reportId]: true,
  });
});

test("keeps the Topic reply binding when saving the report resolution fails", async () => {
  const data = new Map<string, string>();
  let rejectResolutionWrite = true;
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (key === "subagent-reports-resolution" && rejectResolutionWrite) {
        throw new Error("Report resolution storage is unavailable");
      }
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
  const source = { serverId: "host", workspaceId: "workspace", mainAgentId: "main" };
  const reportScopeKey = buildSubagentReportScopeKey(source);
  const reportId = "stream:unsaved-resolution";
  const intent = {
    ...source,
    topicKey: "msg:root",
    clientMessageId: "reply",
    text: "Proceed",
    reportScopeKey,
    reportId,
  };
  const entry = {
    workspaceId: source.workspaceId,
    mainAgentId: source.mainAgentId,
    topicKey: intent.topicKey,
    rootMessageId: "root",
    routedAgentId: source.mainAgentId,
    entryId: "accepted-reply",
    sourceMessageId: intent.clientMessageId,
    text: intent.text,
    role: "user_followup",
    status: "running",
    seq: 1,
    createdAt: "2026-12-03T10:00:00.000Z",
    updatedAt: "2026-12-03T10:00:00.000Z",
  } satisfies TopicThreadEntry;
  const store = createSubagentReportsStore(storage);
  await store.persist.rehydrate();
  const replies = createTopicReplyResolution(storage, store);
  await replies.remember(intent);
  await replies.observe(source, [entry]);
  expect(data.get(intentKey)).toBe(JSON.stringify([intent]));

  const reopened = createSubagentReportsStore(storage);
  await reopened.persist.rehydrate();
  expect(reopened.getState().resolvedReportIdsByScope[reportScopeKey]).toBeUndefined();

  rejectResolutionWrite = false;
  await replies.observe(source, [entry]);
  expect(data.get(intentKey)).toBe("[]");
  await reopened.persist.rehydrate();
  expect(reopened.getState().resolvedReportIdsByScope[reportScopeKey]).toEqual({
    [reportId]: true,
  });
});

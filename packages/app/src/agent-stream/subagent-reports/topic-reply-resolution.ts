import AsyncStorage from "@react-native-async-storage/async-storage";
import type { TopicThreadEntry } from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { StateStorage } from "zustand/middleware";
import { isCanonicalSubagentReportId } from "./model";
import { buildSubagentReportScopeKey, useSubagentReportsStore } from "./store";

const storageKey = "subagent-report-topic-reply-intents";
const maxPendingReplies = 400;
const topicAddressSchema = z.object({
  serverId: z.string().min(1),
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  topicKey: z.string().min(1),
  taskId: z.string().optional(),
  rootMessageId: z.string().optional(),
});
const replyAddressSchema = topicAddressSchema.extend({
  clientMessageId: z.string().min(1),
  text: z.string().min(1),
  expectedAgentId: z.string().optional(),
});
const reportReplyIntentSchema = replyAddressSchema.extend({
  reportId: z.string().refine(isCanonicalSubagentReportId),
  reportScopeKey: z.string().min(1),
  failedEntryId: z.string().optional(),
  failedTopicKey: z.string().optional(),
});

type TopicAddress = z.infer<typeof topicAddressSchema>;
type ReplyAddress = z.infer<typeof replyAddressSchema>;
type ReportReplyIntent = z.infer<typeof reportReplyIntentSchema>;
type ThreadSource = Pick<TopicAddress, "serverId" | "workspaceId" | "mainAgentId">;

function matchesTopicAddress(address: TopicAddress, entry: TopicThreadEntry): boolean {
  const rootMessageId =
    address.rootMessageId ??
    (address.topicKey.startsWith("msg:") ? address.topicKey.slice(4) : undefined);
  const exactTopic = entry.topicKey === address.topicKey;
  // The host can promote a temporary topic to the task bound to that same root.
  const boundTask =
    rootMessageId &&
    address.topicKey === `msg:${rootMessageId}` &&
    entry.rootMessageId === rootMessageId &&
    entry.taskId &&
    entry.topicKey === `task:${entry.taskId}`;
  const taskId =
    address.taskId ??
    (address.topicKey.startsWith("task:") ? address.topicKey.slice(5) : undefined);
  return (
    entry.workspaceId === address.workspaceId &&
    entry.mainAgentId === address.mainAgentId &&
    Boolean(exactTopic || boundTask) &&
    (taskId === undefined || entry.taskId === taskId) &&
    (rootMessageId === undefined || entry.rootMessageId === rootMessageId) &&
    entry.role === "user_followup" &&
    Boolean(entry.entryId)
  );
}

export function matchesTopicReplyEntry(address: ReplyAddress, entry: TopicThreadEntry): boolean {
  return (
    matchesTopicAddress(address, entry) &&
    entry.sourceMessageId === address.clientMessageId &&
    entry.text === address.text &&
    (address.expectedAgentId === undefined || entry.routedAgentId === address.expectedAgentId)
  );
}

function sameReply(left: ReplyAddress, right: ReplyAddress): boolean {
  return (
    buildSubagentReportScopeKey(left) === buildSubagentReportScopeKey(right) &&
    left.topicKey === right.topicKey &&
    left.clientMessageId === right.clientMessageId &&
    left.text === right.text
  );
}

export function createTopicReplyResolution(
  storage: StateStorage,
  reportStore: Pick<typeof useSubagentReportsStore, "getState">,
) {
  let pending = Promise.resolve();
  function update(change: (records: ReportReplyIntent[]) => Promise<ReportReplyIntent[]>) {
    const previous = pending;
    async function save() {
      await previous;
      const raw = await storage.getItem(storageKey);
      const records = raw ? z.array(reportReplyIntentSchema).parse(JSON.parse(raw)) : [];
      const next = await change(records);
      if (next !== records) {
        await storage.setItem(storageKey, JSON.stringify(next));
      }
    }
    // The caller sees this operation's failure. Later operations still run.
    const run = save();
    pending = run.catch(() => {});
    return run;
  }

  function append(records: ReportReplyIntent[], intent: ReportReplyIntent) {
    if (!reportReplyIntentSchema.safeParse(intent).success) {
      throw new Error("Invalid report reply binding.");
    }
    const previous = records.find((record) => sameReply(record, intent));
    if (previous) {
      if (
        previous.reportId !== intent.reportId ||
        previous.reportScopeKey !== intent.reportScopeKey ||
        previous.expectedAgentId !== intent.expectedAgentId
      ) {
        throw new Error("This reply is already bound to another report.");
      }
      return records;
    }
    if (records.length >= maxPendingReplies) {
      throw new Error("Too many pending report replies. Try again after a reply is confirmed.");
    }
    return [...records, intent];
  }

  return {
    remember: (intent: ReportReplyIntent) => update(async (records) => append(records, intent)),
    rememberRetry: (address: ReplyAddress, retryOfEntryId: string, failed?: TopicThreadEntry) =>
      update(async (records) => {
        const previous = records.find(
          (record) =>
            buildSubagentReportScopeKey(record) === buildSubagentReportScopeKey(address) &&
            record.text === address.text &&
            ((record.failedEntryId === retryOfEntryId &&
              (record.failedTopicKey ?? record.topicKey) === address.topicKey) ||
              // An observed failure can be cached even if remembering its entry ID failed.
              (failed?.entryId === retryOfEntryId &&
                failed.status === "error" &&
                failed.topicKey === address.topicKey &&
                matchesTopicReplyEntry(record, failed))),
        );
        if (!previous) return records;
        return append(records, {
          ...previous,
          clientMessageId: address.clientMessageId,
          topicKey: address.topicKey,
          failedEntryId: undefined,
          failedTopicKey: undefined,
        });
      }),
    observe: (source: ThreadSource, entries: readonly TopicThreadEntry[]) =>
      update(async (records) => {
        if (!records.length || !entries.length) return records;
        const scopeKey = buildSubagentReportScopeKey(source);
        const candidates = new Map(entries.map((entry) => [entry.sourceMessageId, entry]));
        let changed = false;
        const remaining: ReportReplyIntent[] = [];
        for (const record of records) {
          const entry = candidates.get(record.clientMessageId);
          if (
            scopeKey !== buildSubagentReportScopeKey(record) ||
            !entry ||
            !matchesTopicReplyEntry(record, entry)
          ) {
            remaining.push(record);
          } else if (entry.status === "error" && record.failedEntryId !== entry.entryId) {
            changed = true;
            remaining.push({
              ...record,
              failedEntryId: entry.entryId,
              failedTopicKey: entry.topicKey,
            });
          } else if (entry.status === "running" || entry.status === "completed") {
            const persisted = await reportStore
              .getState()
              .persistReportResolvedByReply(record.reportScopeKey, record.reportId);
            if (persisted) changed = true;
            else remaining.push(record);
          } else {
            remaining.push(record);
          }
        }
        return changed ? remaining : records;
      }).catch(() => {
        // This is confirmation after sending. Leave the intent for a later observation.
      }),
  };
}

export const topicReplyResolution = createTopicReplyResolution(
  AsyncStorage,
  useSubagentReportsStore,
);

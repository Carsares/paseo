import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AgentFinishReportSchema } from "@getpaseo/protocol/messages";
import { writeJsonFileAtomic } from "../../../atomic-file.js";
import type { FinishSubscription, FinishSubscriptionStore } from "../index.js";
import { reportTopicEvidenceSchema } from "../artifacts.js";

const recordsSchema = z.array(
  z.object({
    id: z.string().min(1),
    callerAgentId: z.string().min(1),
    callerServerId: z.string().min(1).optional(),
    childAgentId: z.string().min(1),
    serverId: z.string().min(1).optional(),
    requireParentOwnership: z.boolean().optional(),
    followupReport: z.boolean().optional(),
    exceptionalOnly: z.boolean().optional(),
    pullSourceId: z.string().optional(),
    report: AgentFinishReportSchema.optional(),
    directParentReport: z.literal(true).optional(),
    topicEvidence: reportTopicEvidenceSchema.optional(),
    suppressFinished: z.boolean().optional(),
    supersedesFinished: z.array(z.string()).optional(),
    reportTurnId: z.string().optional(),
    localReportSource: z.literal("unverified_task_labels").optional(),
    taskId: z.string().min(1).optional(),
    rootMessageId: z.string().min(1).optional(),
  }),
);

export function createJsonFinishSubscriptionStore(
  paseoHome: string,
  filename = "finish-subscriptions.json",
): FinishSubscriptionStore {
  const file = join(paseoHome, filename);
  let records: FinishSubscription[] | undefined;
  let pending = Promise.resolve();
  async function load(): Promise<FinishSubscription[]> {
    if (records) return records;
    try {
      records = recordsSchema.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      records = [];
    }
    return records;
  }
  function serialized<T>(action: () => Promise<T>): Promise<T> {
    const result = pending.then(action);
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async function mutate(
    update: (current: FinishSubscription[]) => FinishSubscription[],
  ): Promise<void> {
    const next = update(await load());
    await writeJsonFileAtomic(file, next);
    records = next;
  }
  return {
    list: () => serialized(async () => (await load()).map((record) => Object.assign({}, record))),
    put: (subscription) =>
      serialized(() =>
        mutate((current) => [
          ...current.filter((record) => record.id !== subscription.id),
          { ...subscription },
        ]),
      ),
    remove: (id) =>
      serialized(() => mutate((current) => current.filter((record) => record.id !== id))),
  };
}

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  TopicControlConclusion,
  TopicControlEvidenceRef,
  TopicControlInputReceipt,
  TopicControlScope,
  TopicControlTurn,
  WorkspaceTopicControlOutbound,
  WorkspaceTopicControlRequest,
} from "@getpaseo/protocol";
import { writeJsonFileAtomic } from "../atomic-file.js";
import type { WorkspaceTask } from "../agent/task-ledger/index.js";
import {
  reportArtifactSchema,
  type ReportArtifact,
} from "../agent/finish-subscriptions/artifacts.js";

export type TopicVerificationState = NonNullable<
  NonNullable<WorkspaceTask["closure"]>["verification"]
>["state"];

export type Request<T extends WorkspaceTopicControlRequest["type"]> = Extract<
  WorkspaceTopicControlRequest,
  { type: T }
>;
export type Result<T extends WorkspaceTopicControlOutbound["type"]> =
  Extract<WorkspaceTopicControlOutbound, { type: T }> extends { payload: { result: infer R } }
    ? R
    : never;

export interface TurnBinding {
  scope: TopicControlScope & { rootMessageId: string };
  delegationId: string;
  turn: TopicControlTurn;
  sourceMessageId: string;
  delegationMessageId?: string;
  operationId?: string;
}

export interface ObservedTurn extends TurnBinding {
  state: "running" | "completed" | "failed" | "stopped";
  observedAt: string;
  finishedAttentionTimestamp?: string;
  conclusion?: TopicControlConclusion;
  inputReply?: { text: string; sourceMessageId: string };
}

export interface Evidence {
  binding: TurnBinding;
  ref: TopicControlEvidenceRef;
  sourceMessageId: string;
  text: string;
  kind: "body" | "summary";
  verificationState?: TopicVerificationState;
  reportState?: "received" | "blocked" | "empty";
  artifacts?: ReportArtifactRecord[];
}

export interface ReportArtifactRecord {
  kind: ReportArtifact["kind"];
  label: string;
  evidenceRef: TopicControlEvidenceRef;
  digest: string;
}

export function reportArtifactDigest(artifact: ReportArtifact): string {
  return fingerprint(
    artifact.kind === "screenshot"
      ? [artifact.kind, artifact.label, artifact.image.mimeType, artifact.image.dataBase64]
      : [artifact.kind, artifact.label, artifact.text],
  );
}

export const topicMilestoneSummaries = {
  dispatched: "The delegation was dispatched.",
  started: "The turn started.",
  waiting_permission: "The turn requested permission.",
  permission_resolved: "The permission request was resolved.",
  permission_expired: "The permission request expired.",
  input_delivered: "The input was delivered to this turn.",
  completed: "The turn completed.",
  failed: "The turn failed.",
  stopped: "The turn stopped.",
  report_received: "A completion report was received.",
  report_blocked: "A blocked report was received.",
  report_empty: "A report without a summary was received.",
} as const;

export interface TopicMilestone {
  key: string;
  binding: TurnBinding;
  phase: keyof typeof topicMilestoneSummaries;
  observedAt: string;
  revision: number;
  ref: TopicControlEvidenceRef;
  owner?: string;
}

export interface PermissionRecord {
  binding: TurnBinding;
  sourceRequestId: string;
  requestedAt: string;
  unreviewableFileChange?: boolean;
  revision: number;
  state: "pending" | "resolving" | "resolved" | "expired" | "unknown";
  choice?: string;
  actor?: string;
  decision?: "allow" | "deny";
  resolvedAt?: string;
}

export type InputRequest = Request<"workspace.topic.control.input.request">;
export type QueuedInput = Extract<InputRequest, { intent: "queue" }>;

export interface InputRecord {
  scope: TurnBinding["scope"];
  owner: string;
  receipt: TopicControlInputReceipt;
  fingerprint: string;
  claimed: boolean;
  intent: "queue" | "steer";
  input?: Pick<QueuedInput, "text" | "images">;
  generation?: string;
  implicit?: boolean;
}

export interface ActionRecord {
  fingerprint: string;
  result:
    | Result<"workspace.topic.control.input.response">
    | Result<"workspace.topic.control.stop.response">
    | Result<"workspace.topic.control.withdraw.response">
    | Result<"workspace.topic.control.permission.respond.response">;
}

export interface TopicControlData {
  revision: number;
  turns: ObservedTurn[];
  evidence: Evidence[];
  permissions: PermissionRecord[];
  inputs: InputRecord[];
  actions: [string, ActionRecord][];
  milestones?: TopicMilestone[];
  acceptancePins?: [requestId: string, evidence: TopicControlEvidenceRef | null][];
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function delegationIdentity(
  workspaceId: string,
  serverId: string,
  agentId: string,
  messageId: string,
): string {
  return fingerprint(["topic-delegation", 1, workspaceId, serverId, agentId, messageId]);
}

export function sameTurn(a: TopicControlTurn, b: TopicControlTurn): boolean {
  return (
    a.targetAgentId === b.targetAgentId &&
    a.targetServerId === b.targetServerId &&
    a.sessionGeneration === b.sessionGeneration &&
    a.turnId === b.turnId
  );
}

export function sameBinding(a: TurnBinding, b: TurnBinding): boolean {
  return (
    a.scope.workspaceId === b.scope.workspaceId &&
    a.scope.mainAgentId === b.scope.mainAgentId &&
    a.scope.rootMessageId === b.scope.rootMessageId &&
    a.scope.taskId === b.scope.taskId &&
    a.delegationId === b.delegationId &&
    sameTurn(a.turn, b.turn)
  );
}

export class TopicControlStore {
  private readonly directory: string;
  private readonly tails = new Map<string, Promise<void>>();

  constructor(paseoHome: string) {
    this.directory = join(paseoHome, "topic-control");
  }

  private artifactPath(id: string): string {
    return join(this.directory, "artifacts", `${fingerprint(id)}.json`);
  }

  async writeReportArtifact(ref: TopicControlEvidenceRef, artifact: ReportArtifact): Promise<void> {
    await mkdir(join(this.directory, "artifacts"), { recursive: true, mode: 0o700 });
    await writeJsonFileAtomic(this.artifactPath(ref.evidenceId), artifact);
  }

  async readReportArtifact(record: ReportArtifactRecord): Promise<ReportArtifact | undefined> {
    try {
      const file = await open(
        this.artifactPath(record.evidenceRef.evidenceId),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stats = await file.stat();
        if (!stats.isFile() || stats.size === 0 || stats.size > 100 * 1024) return undefined;
        const bytes = Buffer.alloc(stats.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) return undefined;
          offset += bytesRead;
        }
        const artifact = reportArtifactSchema.safeParse(JSON.parse(bytes.toString("utf8")));
        if (artifact.success && reportArtifactDigest(artifact.data) === record.digest)
          return artifact.data;
      } finally {
        await file.close();
      }
    } catch {
      // Unavailable snapshots have no live-file fallback.
    }
    return undefined;
  }

  run<T>(
    workspaceId: string,
    operation: (data: TopicControlData, write: () => Promise<void>) => T | Promise<T>,
  ): Promise<T> {
    const file = join(this.directory, `${fingerprint(workspaceId)}.json`);
    const previous = this.tails.get(file) ?? Promise.resolve();
    const next = previous.then(async () => {
      let data: TopicControlData;
      try {
        data = JSON.parse(await readFile(file, "utf8")) as TopicControlData;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        data = { revision: 0, turns: [], evidence: [], permissions: [], inputs: [], actions: [] };
      }
      return operation(data, async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await writeJsonFileAtomic(file, data);
      });
    });
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(file, tail);
    void tail.then(() => {
      if (this.tails.get(file) === tail) this.tails.delete(file);
      return undefined;
    });
    return next;
  }
}

export type TopicControlObservation =
  | { kind: "started"; binding: TurnBinding }
  | { kind: "input_reply"; binding: TurnBinding; body: { text: string; sourceMessageId: string } }
  | { kind: "input_reply_removed"; binding: TurnBinding }
  | {
      kind: "stopped" | "failed" | "completed";
      binding: TurnBinding;
      body?: { text: string; sourceMessageId: string };
      replyToInput?: boolean;
      finishedAttentionTimestamp?: string;
    }
  | {
      kind: "permission";
      binding: TurnBinding;
      sourceRequestId: string;
      unreviewableFileChange?: boolean;
    }
  | {
      kind: "permission_resolved";
      binding: TurnBinding;
      sourceRequestId: string;
      decision: "allow" | "deny" | "expired";
    };

export interface TopicControlObserver {
  observe(event: TopicControlObservation): void;
  listVerificationDeliveries(
    scope: Pick<TurnBinding["scope"], "workspaceId" | "mainAgentId">,
    tasks: WorkspaceTask[],
  ): Promise<
    Array<{ taskId: string; evidenceId: string; kind: Evidence["kind"]; preview: string }>
  >;
  recordVerification<T>(
    scope: TurnBinding["scope"],
    evidenceId: string,
    state: TopicVerificationState,
    updateTask: () => Promise<T>,
  ): Promise<T>;
  claimPermission(
    binding: TurnBinding,
    sourceRequestId: string,
    choice: string,
    actor: string | undefined,
  ): Promise<void>;
  permissionSettlement(
    binding: TurnBinding,
    sourceRequestId: string,
  ): Promise<PermissionRecord | undefined>;
  finishPermission(
    binding: TurnBinding,
    sourceRequestId: string,
    decision: "allow" | "deny" | "unknown" | "expired" | "rejected",
  ): Promise<void>;
}

import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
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

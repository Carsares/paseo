import { randomUUID } from "node:crypto";
import type {
  TopicControlEvidenceRef,
  TopicControlPermissionView,
  TopicControlScope,
  TopicControlSnapshot,
  TopicControlTurn,
  TopicControlView,
  WorkspaceTopicControlOutbound,
  WorkspaceTopicControlRequest,
  WorkspaceTopicControlUpdatedMessage,
} from "@getpaseo/protocol";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { TopicAnchorSummary, WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { AgentTurnBusyError, AgentTurnChangedError } from "../agent/agent-prompt.js";
import { ensureUnarchivedAgentLoaded } from "../agent/agent-loading.js";
import { TopicTurnChangedError, type AgentManager } from "../agent/agent-manager.js";
import { buildAgentPrompt } from "../agent/prompt-attachments.js";
import type { WorkspaceTask } from "../agent/task-ledger/index.js";
import { isLocalTaskChild } from "../agent/task-ledger/reuse.js";
import { isActiveWorkspaceTask } from "../agent/task-ledger/touched-files.js";
import type { RouteCandidate } from "../agent/main-control-auxiliary-model.js";
import { PermissionResponseAdmissionError } from "../agent/permission-response.js";
import { DurableItemEvidenceError } from "../durable-items/evidence.js";
import type { AgentStorage, StoredAgentRecord } from "../agent/agent-storage.js";
import type { TopicThreadStore } from "../topic-threads/store.js";
import type { ReportTopicEvidence } from "../agent/finish-subscriptions/artifacts.js";
import { TopicDecisionError } from "../topic-threads/reply-router.js";
import {
  cardPermissionActions,
  makePermissionResponse,
  permissionRequestForCard,
} from "./permission.js";
import {
  delegationIdentity,
  fingerprint,
  reportArtifactDigest,
  sameBinding,
  sameTurn,
  TopicControlStore,
  topicMilestoneSummaries,
  type Evidence,
  type InputRecord,
  type InputRequest,
  type ObservedTurn,
  type PermissionRecord,
  type Request,
  type Result,
  type TopicControlData,
  type TopicControlObservation,
  type TopicControlObserver,
  type TopicMilestone,
  type TopicVerificationState,
  type TurnBinding,
} from "./store.js";

type Scope = TurnBinding["scope"];
type WorkspaceScope = Pick<Scope, "workspaceId" | "mainAgentId">;
export type TopicControlContentUpdate = Omit<
  Extract<
    WorkspaceTopicControlUpdatedMessage["payload"],
    { change: { kind: "refresh" | "removed" } }
  >,
  "subscriptionId"
>;
type RouteResult = Result<"workspace.topic.control.target.resolve.response">;
type Route = Extract<RouteResult, { status: "resolved" }> & { scope: Scope };
type Intent = InputRequest["intent"];
type InputResult = Result<"workspace.topic.control.input.response">;
type StopResult = Result<"workspace.topic.control.stop.response">;
type StopReceipt = Extract<StopResult, { status: "accepted" }>;
type WithdrawResult = Result<"workspace.topic.control.withdraw.response">;
type PermissionResult = Result<"workspace.topic.control.permission.respond.response">;
type Delegation = NonNullable<TopicAnchorSummary["delegations"]>[number];
type ProjectedDelegation = TopicControlView["delegations"][number];
type Report = TopicControlView["reportCoverage"]["reports"][number];
type UnlocatedPermission = NonNullable<TopicControlSnapshot["unlocatedPermissions"]>[number];
type RouteDirectoryEntry = RouteCandidate & { identity: string };
type SpecialistDelivery = NonNullable<TopicControlView["currentSpecialistDelivery"]>;
type AcceptanceSource = Pick<
  WorkspaceDurableItem,
  | "workspaceId"
  | "requestId"
  | "sourceAgentId"
  | "sourceTurnId"
  | "rootMessageId"
  | "taskId"
  | "topicKey"
>;

export interface TopicControlAccess {
  owner: string;
  source: object;
  canRead: () => boolean;
  canWrite: () => boolean;
}

interface Dependencies {
  paseoHome: string;
  serverId: string;
  manager: AgentManager;
  storage: AgentStorage;
  threads: TopicThreadStore;
  requireMain: (scope: WorkspaceScope) => Promise<void>;
  listTasks: (workspaceId: string) => Promise<WorkspaceTask[]>;
  listItems: (workspaceId: string) => Promise<WorkspaceDurableItem[]>;
  expireSupersededAcceptances?: (
    workspaceId: string,
    isSuperseded: (item: WorkspaceDurableItem) => boolean,
  ) => Promise<void>;
  available: (scope: WorkspaceScope) => Promise<boolean>;
  logger: Logger;
  publish: (change: TopicControlContentUpdate) => void;
  onDelegationCompleted?: (binding: TurnBinding) => void;
}

interface Topic {
  scope: Scope;
  title?: string;
  delegations: Delegation[];
  task?: WorkspaceTask;
  requiredReports: Set<string>;
  specialistOrigins: Map<
    string,
    { mainTurn: TopicControlTurn; turnId: string; messageId: string; replaced: boolean }
  >;
  promotedMainTurns: TopicControlTurn[];
  allowRootAlias: boolean;
}

interface RouteGrant {
  access: TopicControlAccess;
  route: Route;
  generation: string;
  intent: Intent;
  implicit: boolean;
  expiresAt: number;
}

const pageSize = 32;
const milestoneLimit = 16;
const unlocatedPermissionsRefresh = "scope:unlocated-permissions";
const unknownVerification = "未记录验证证据";
const unconfirmedInput = "Input was delivered. Effectiveness could not be confirmed.";
function taskVerificationGaps(state?: TopicVerificationState) {
  switch (state) {
    case "passed":
      return [];
    case "failed":
      return ["任务验证未通过"];
    case "blocked":
      return ["任务验证受阻"];
    case "not_run":
      return ["任务验证未运行"];
    case "skipped":
      return ["任务验证已跳过"];
    default:
      return [unknownVerification];
  }
}
const now = () => new Date().toISOString();
const newest = <T>(values: readonly T[], max = 32): T[] => values.slice(-max).reverse();

function inTopic(scope: Scope, topic: Topic): boolean {
  const expected = topic.scope;
  return (
    scope.workspaceId === expected.workspaceId &&
    scope.mainAgentId === expected.mainAgentId &&
    scope.rootMessageId === expected.rootMessageId &&
    (scope.taskId === expected.taskId || (scope.taskId === undefined && topic.allowRootAlias))
  );
}

function targetMatches(binding: TurnBinding, topic: Topic, delegationId: string): boolean {
  if (binding.delegationId !== delegationId) return false;
  if (inTopic(binding.scope, topic)) return true;
  if (isPromotedMainTurn(binding, topic)) return true;
  // An admitted dispatch can identify the track for an older, unscoped observation.
  return (
    binding.scope.taskId === undefined &&
    binding.scope.workspaceId === topic.scope.workspaceId &&
    binding.scope.mainAgentId === topic.scope.mainAgentId &&
    binding.scope.rootMessageId === topic.scope.rootMessageId &&
    topic.delegations.some(
      (entry) =>
        delegationIdentity(
          topic.scope.workspaceId,
          entry.serverId,
          entry.agentId,
          entry.messageId,
        ) === delegationId,
    )
  );
}

function isPromotedMainTurn(binding: TurnBinding, topic: Topic): boolean {
  const { scope, turn, sourceMessageId } = binding;
  return (
    scope.taskId === undefined &&
    scope.workspaceId === topic.scope.workspaceId &&
    scope.mainAgentId === topic.scope.mainAgentId &&
    scope.rootMessageId === topic.scope.rootMessageId &&
    sourceMessageId === scope.rootMessageId &&
    turn.targetAgentId === scope.mainAgentId &&
    topic.promotedMainTurns.some((candidate) => sameTurn(candidate, turn))
  );
}

function scopeMatches(selector: TopicControlScope, topic: Topic): boolean {
  const { scope } = topic;
  return (
    (selector.topicKey === scope.topicKey ||
      ((topic.allowRootAlias ||
        (selector.taskId === scope.taskId && selector.taskId !== undefined)) &&
        selector.topicKey === "msg:" + scope.rootMessageId)) &&
    (selector.rootMessageId === undefined || selector.rootMessageId === scope.rootMessageId) &&
    (selector.taskId === undefined || selector.taskId === scope.taskId)
  );
}

function permissionResult(record: PermissionRecord): PermissionResult {
  if (record.state === "resolved" && record.decision && record.resolvedAt)
    return {
      status: "already_resolved",
      decision: record.decision,
      resolvedAt: record.resolvedAt,
      revision: record.revision,
    };
  return { status: record.state === "expired" ? "stale" : "unknown" };
}

export class TopicControlService implements TopicControlObserver {
  readonly epoch = randomUUID();
  private readonly store: TopicControlStore;
  private readonly grants = new Map<string, RouteGrant>();
  private readonly queueAccess = new Map<string, TopicControlAccess>();
  private readonly reconcilingInputs = new Set<string>();
  private readonly waiting = new Map<string, Scope>();
  private readonly running = new Set<string>();
  private readonly pendingUnlocated = new Map<string, { scope: WorkspaceScope; ids: string[] }>();
  private readonly listSources = new WeakMap<object, string>();
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly deps: Dependencies) {
    this.store = new TopicControlStore(deps.paseoHome);
    deps.manager.setTopicControlObserver(this);
    this.unsubscribe = deps.manager.subscribe((event) => {
      if (event.type === "agent_state") {
        if (event.agent.workspaceId) this.wake(event.agent.workspaceId);
        this.observeUnlocatedPermissions(event.agent.id);
      } else if (event.type === "agent_removed") {
        this.observeUnlocatedPermissions(event.agentId);
      }
    });
    this.timer = setInterval(() => {
      for (const workspaceId of this.waiting.keys()) this.wake(workspaceId);
    }, 1000);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    this.deps.manager.setTopicControlObserver(undefined);
    this.unsubscribe();
    clearInterval(this.timer);
    this.grants.clear();
    this.queueAccess.clear();
    this.pendingUnlocated.clear();
  }

  async available(scope: WorkspaceScope): Promise<boolean> {
    if (this.closed || !(await this.deps.available(scope))) return false;
    try {
      await this.deps.requireMain(scope);
      return true;
    } catch {
      return false;
    }
  }

  async mainControlRouteDirectory(
    scope: WorkspaceScope,
    signal: AbortSignal,
  ): Promise<RouteDirectoryEntry[]> {
    if (!(await this.available(scope)) || signal.aborted) return [];
    const { manager, storage } = this.deps;
    const [topics, stored] = await Promise.all([
      this.topics(scope),
      storage.listByWorkspaces(new Set([scope.workspaceId])),
    ]);
    if (signal.aborted) return [];
    const main = manager.getAgent(scope.mainAgentId);
    const mainGeneration = manager.getTopicSessionGeneration(scope.mainAgentId);
    if (
      !main ||
      !mainGeneration ||
      main.internal ||
      main.workspaceId !== scope.workspaceId ||
      !stored.some((record) => record.id === main.id && !record.archivedAt)
    )
      return [];

    const candidates: RouteDirectoryEntry[] = [];
    for (const topic of topics) {
      const candidate = this.mainControlTopicCandidate(topic, mainGeneration);
      if (candidate) candidates.push(candidate);
    }
    for (const record of stored) {
      const recipient = this.mainControlSpecialistCandidate(scope, record);
      if (recipient) candidates.push(recipient);
    }
    return candidates;
  }

  private mainControlTopicCandidate(
    topic: Topic,
    mainGeneration: string,
  ): RouteDirectoryEntry | undefined {
    const { scope, task } = topic;
    const title = (task?.title ?? topic.title)?.trim().slice(0, 160);
    if (!title || (task && !isActiveWorkspaceTask(task))) return;
    const { serverId } = this.deps;
    const { leadAgentId, leadServerId } = task ?? {};
    const recipientServerId = leadAgentId ? (leadServerId ?? serverId) : serverId;
    // The topic key stays stable when its lead moves, even between hosts.
    return {
      target: { kind: "topic", id: scope.topicKey },
      title,
      identity: fingerprint([
        scope,
        task?.createdAt,
        mainGeneration,
        leadAgentId ?? scope.mainAgentId,
        recipientServerId,
      ]),
    };
  }

  private mainControlSpecialistCandidate(
    scope: WorkspaceScope,
    record: StoredAgentRecord,
  ): RouteDirectoryEntry | undefined {
    if (record.archivedAt || record.internal || record.background) return;
    const { manager, serverId } = this.deps;
    const agent = manager.getAgent(record.id);
    if (
      !agent ||
      agent.internal ||
      agent.workspaceId !== scope.workspaceId ||
      !isLocalTaskChild(agent.labels, scope.mainAgentId, serverId) ||
      !isLocalTaskChild(record.labels, scope.mainAgentId, serverId)
    )
      return;
    const generation = manager.getTopicSessionGeneration(record.id);
    const title = record.title?.trim().slice(0, 160);
    if (generation && title)
      return {
        target: { kind: "agent", id: record.id },
        title,
        identity: fingerprint([serverId, record.id, generation]),
      };
  }

  revision(workspaceId: string): Promise<number> {
    return this.store.run(workspaceId, (data) => data.revision);
  }

  private unlocatedPermissionScope(agentId: string): WorkspaceScope | undefined {
    const agent = this.deps.manager.getAgent(agentId);
    if (!agent?.session || agent.internal || !agent.workspaceId) return;
    const parent = getParentAddressFromLabels(agent.labels, this.deps.serverId);
    if (!parent || parent.serverId !== this.deps.serverId || parent.agentId === agentId) return;
    return { workspaceId: agent.workspaceId, mainAgentId: parent.agentId };
  }

  private observeUnlocatedPermissions(agentId: string): void {
    const previous = this.pendingUnlocated.get(agentId);
    const scope = this.unlocatedPermissionScope(agentId);
    const ids = scope ? this.deps.manager.getUnboundTopicPermissionIds(agentId).sort() : [];
    const sameScope =
      previous?.scope.workspaceId === scope?.workspaceId &&
      previous?.scope.mainAgentId === scope?.mainAgentId;
    if (
      sameScope &&
      previous?.ids.length === ids.length &&
      ids.every((id, i) => id === previous.ids[i])
    )
      return;
    if (scope && ids.length) this.pendingUnlocated.set(agentId, { scope, ids });
    else this.pendingUnlocated.delete(agentId);
    if (previous && !sameScope) this.publishUnlocatedRefresh(previous.scope);
    if (scope && (ids.length || (previous && sameScope))) this.publishUnlocatedRefresh(scope);
  }

  private publishUnlocatedRefresh(scope: WorkspaceScope): void {
    // This key cannot match a topic. Existing clients already refetch the full scope on refresh.
    void this.change(
      {
        ...scope,
        topicKey: unlocatedPermissionsRefresh,
        rootMessageId: unlocatedPermissionsRefresh,
      },
      () => true,
    ).catch((err: unknown) =>
      this.deps.logger.warn({ err, ...scope }, "Could not refresh unlocated permissions"),
    );
  }

  private unlocatedPermissions(
    scope: WorkspaceScope,
    data: TopicControlData,
  ): UnlocatedPermission[] {
    const targetServerId = this.deps.serverId;
    const bound = new Set(
      data.permissions
        .filter(({ binding }) => binding.turn.targetServerId === targetServerId)
        .map(({ binding, sourceRequestId }) =>
          JSON.stringify([binding.turn.targetAgentId, sourceRequestId]),
        ),
    );
    const results: UnlocatedPermission[] = [];
    for (const { id: targetAgentId } of this.deps.manager
      .listAgents()
      .sort((a, b) => a.id.localeCompare(b.id))) {
      const owner = this.unlocatedPermissionScope(targetAgentId);
      if (owner?.workspaceId !== scope.workspaceId || owner.mainAgentId !== scope.mainAgentId)
        continue;
      for (const sourceRequestId of this.deps.manager
        .getUnboundTopicPermissionIds(targetAgentId)
        .sort()) {
        if (bound.has(JSON.stringify([targetAgentId, sourceRequestId]))) continue;
        if (sourceRequestId.length > 512 || targetAgentId.length > 512) continue;
        results.push({ targetServerId, targetAgentId, sourceRequestId });
      }
    }
    return results;
  }

  private async change<T>(
    scope: Scope,
    change: (data: TopicControlData, revision: number) => T | undefined | Promise<T | undefined>,
    shouldWrite: (result: T) => boolean = () => true,
  ): Promise<T | undefined> {
    return this.store.run(scope.workspaceId, async (data, write) => {
      const revision = data.revision + 1;
      const result = await change(data, revision);
      if (result === undefined || !shouldWrite(result)) return result;
      data.revision = revision;
      await write();
      this.deps.publish({
        workspaceId: scope.workspaceId,
        mainAgentId: scope.mainAgentId,
        topicKey: scope.topicKey,
        snapshotEpoch: this.epoch,
        revision,
        change: { kind: "refresh" },
      });
      return result;
    });
  }

  observe(event: TopicControlObservation): void {
    if (this.closed) return;
    const { binding } = event;
    const observedAt = now();
    const promise =
      event.kind === "permission_resolved"
        ? this.finishPermission(binding, event.sourceRequestId, event.decision, observedAt)
        : this.change(binding.scope, async (data, revision) => {
            if (event.kind === "input_reply" || event.kind === "input_reply_removed") {
              const turn = data.turns.find((candidate) => sameBinding(candidate, binding));
              if (!turn) return;
              if (event.kind === "input_reply_removed") {
                if (turn.inputReply) {
                  delete turn.inputReply;
                  return true;
                }
                return;
              }
              const input = data.inputs.find(
                ({ receipt }) => receipt.operationId === binding.operationId,
              );
              if (
                !turn.inputReply &&
                input?.intent === "queue" &&
                input.receipt.turn &&
                sameTurn(input.receipt.turn, binding.turn) &&
                input.receipt.deliveryState === "delivered"
              ) {
                turn.inputReply = { ...event.body, text: event.body.text.slice(0, 4096) };
                return true;
              }
              return;
            }
            if (event.kind === "permission") {
              if (
                data.permissions.some(
                  (record) =>
                    record.sourceRequestId === event.sourceRequestId &&
                    sameBinding(binding, record.binding),
                )
              )
                return;
              if (
                !data.turns.some((turn) => sameBinding(binding, turn) && turn.state === "running")
              )
                return;
              data.permissions.push({
                binding,
                sourceRequestId: event.sourceRequestId,
                requestedAt: observedAt,
                unreviewableFileChange: event.unreviewableFileChange,
                state: "pending",
                revision,
              });
              this.recordMilestone(data, binding, {
                phase: "waiting_permission",
                sourceId: event.sourceRequestId,
                revision,
                observedAt,
              });
              return true;
            }
            if (event.kind === "started") {
              if (data.turns.some((turn) => sameBinding(binding, turn))) return;
              await this.recordMilestoneDispatch(data, binding, revision);
              data.turns.push({ ...binding, state: "running", observedAt });
              this.recordMilestone(data, binding, {
                phase: "started",
                sourceId: binding.sourceMessageId,
                revision,
                observedAt,
              });
              const input = data.inputs.find(
                ({ receipt }) => receipt.operationId === binding.operationId,
              );
              if (input?.claimed)
                this.markInputDelivered(data, input, binding, revision, observedAt);
              return true;
            }
            return this.observeTerminal(data, event, revision, observedAt);
          });
    void promise
      .then((changed) => {
        this.wake(binding.scope.workspaceId);
        if (changed && event.kind === "completed" && event.body?.text.trim())
          this.scheduleAcceptanceReconciliation(binding.scope.workspaceId);
        if (
          changed &&
          event.kind === "completed" &&
          event.finishedAttentionTimestamp &&
          binding.delegationMessageId &&
          binding.turn.targetAgentId !== binding.scope.mainAgentId
        ) {
          return this.deps.onDelegationCompleted?.(binding);
        }
        return undefined;
      })
      .catch((error: unknown) =>
        this.deps.logger.warn(
          { err: error, kind: event.kind },
          "Could not save topic control observation",
        ),
      );
  }

  private async recordMilestoneDispatch(
    data: TopicControlData,
    binding: TurnBinding,
    revision: number,
  ): Promise<void> {
    const { delegationMessageId, sourceMessageId, scope, turn } = binding;
    if (!delegationMessageId || delegationMessageId !== sourceMessageId || binding.operationId)
      return;
    const dispatch = await this.deps.manager.topicDelegations
      ?.forReport({
        workspaceId: scope.workspaceId,
        mainAgentId: scope.mainAgentId,
        serverId: turn.targetServerId,
        agentId: turn.targetAgentId,
        turnId: turn.turnId,
        messageId: delegationMessageId,
      })
      .catch((error: unknown) => {
        this.deps.logger.warn({ err: error }, "Could not read admitted topic dispatch");
        return undefined;
      });
    if (
      !dispatch ||
      dispatch.rootMessageId !== scope.rootMessageId ||
      dispatch.taskId !== scope.taskId ||
      dispatch.turnId !== turn.turnId ||
      dispatch.priorTurnIds?.length
    )
      return;
    this.recordMilestone(data, binding, {
      phase: "dispatched",
      sourceId: delegationMessageId,
      revision,
      observedAt: dispatch.createdAt,
    });
  }

  private recordMilestone(
    data: TopicControlData,
    binding: TurnBinding,
    event: Omit<TopicMilestone, "key" | "binding" | "ref"> & {
      sourceId: string;
      ref?: TopicControlEvidenceRef;
    },
  ): void {
    const { phase, sourceId, revision, observedAt, owner } = event;
    const { scope, delegationId, turn } = binding;
    const key = fingerprint([
      "topic-milestone",
      scope.workspaceId,
      scope.mainAgentId,
      scope.rootMessageId,
      scope.taskId,
      delegationId,
      turn,
      phase,
      sourceId,
    ]);
    const milestones = (data.milestones ??= []);
    if (milestones.some((item) => item.key === key)) return;
    const bucket = milestones.filter(
      (item) =>
        item.owner === owner &&
        item.binding.scope.mainAgentId === scope.mainAgentId &&
        item.binding.scope.rootMessageId === scope.rootMessageId &&
        item.binding.scope.taskId === scope.taskId,
    );
    const oldest = bucket.at(-milestoneLimit);
    if (oldest) milestones.splice(milestones.indexOf(oldest), 1);
    milestones.push({
      key,
      binding,
      phase,
      observedAt,
      revision,
      ref:
        event.ref?.evidenceRevision === revision
          ? event.ref
          : { ...turn, evidenceId: key, evidenceRevision: revision },
      owner,
    });
  }

  private currentVerificationDeliveries(
    data: TopicControlData,
    scope: WorkspaceScope,
    tasks: ReadonlyArray<Pick<WorkspaceTask, "taskId" | "rootMessageId">>,
  ): Evidence[] {
    const exactTasks = new Map(tasks.map((task) => [task.taskId, task.rootMessageId]));
    const latest = new Map<string, (typeof data.turns)[number]>();
    for (const turn of data.turns) {
      if (
        turn.scope.mainAgentId === scope.mainAgentId &&
        turn.scope.taskId !== undefined &&
        exactTasks.get(turn.scope.taskId) === turn.scope.rootMessageId
      )
        latest.set(JSON.stringify([turn.scope.taskId, turn.delegationId]), turn);
    }
    const ids = new Set<string>();
    for (const turn of latest.values()) {
      const body = this.acceptanceEvidence(data, turn);
      if (body) ids.add(body.evidenceId);
      const report = data.evidence.findLast(
        (item) => item.reportState && item.text && sameBinding(item.binding, turn),
      );
      if (report) ids.add(report.ref.evidenceId);
    }
    return data.evidence.filter(({ ref }) => ids.has(ref.evidenceId));
  }

  listVerificationDeliveries(scope: WorkspaceScope, tasks: WorkspaceTask[]) {
    return this.store.run(scope.workspaceId, (data) =>
      newest(this.currentVerificationDeliveries(data, scope, tasks)).map((item) => ({
        taskId: item.binding.scope.taskId!,
        evidenceId: item.ref.evidenceId,
        kind: item.kind,
        preview: item.text.slice(0, 512),
      })),
    );
  }

  async recordVerification<T>(
    scope: Scope,
    evidenceId: string,
    state: TopicVerificationState,
    updateTask: () => Promise<T>,
  ): Promise<T> {
    if (!scope.taskId) throw new TopicDecisionError("A verification result requires a task.");
    const { taskId, rootMessageId } = scope;
    const recorded = await this.change(scope, async (data) => {
      const evidence = this.currentVerificationDeliveries(data, scope, [
        { taskId, rootMessageId },
      ]).find(({ ref }) => ref.evidenceId === evidenceId);
      if (!evidence) return;
      const task = await updateTask();
      evidence.verificationState = state;
      return { task };
    });
    if (!recorded)
      throw new TopicDecisionError("The verification delivery is unavailable or changed.");
    return recorded.task;
  }

  private evidenceVerificationGaps(evidence: Evidence | undefined) {
    if (evidence?.kind === "summary" && !evidence.reportState) return [];
    return taskVerificationGaps(evidence?.verificationState);
  }

  private projectConclusion(
    conclusion: TopicControlView["delegations"][number]["conclusion"],
    evidence: Evidence[],
  ) {
    if (!conclusion) return;
    if (conclusion.resultKind === "missing")
      return {
        ...conclusion,
        verificationGaps: [
          "No attributable assistant reply was recorded for this turn.",
          unknownVerification,
        ],
      };
    const evidenceId = "evidenceRef" in conclusion ? conclusion.evidenceRef.evidenceId : undefined;
    return {
      ...conclusion,
      verificationGaps: this.evidenceVerificationGaps(
        evidence.find(({ ref }) => ref.evidenceId === evidenceId),
      ),
    };
  }

  private observeTerminal(
    data: TopicControlData,
    event: Extract<TopicControlObservation, { kind: "completed" | "failed" | "stopped" }>,
    revision: number,
    observedAt: string,
  ): true | undefined {
    const { binding } = event;
    const turn = data.turns.find((record) => sameBinding(binding, record));
    if (!turn || turn.state !== "running") return;
    turn.state = event.kind;
    turn.finishedAttentionTimestamp = event.finishedAttentionTimestamp;
    for (const permission of data.permissions) {
      if (permission.state === "pending" && sameBinding(permission.binding, binding)) {
        permission.state = "expired";
        permission.revision = revision;
      }
    }
    const input = data.inputs.find(({ receipt }) => receipt.operationId === binding.operationId);
    const bodyRef =
      event.kind === "completed"
        ? this.recordCompletedConclusion(data, turn, event.body, revision)
        : undefined;
    if (bodyRef && event.replyToInput !== false && input?.receipt.deliveryState === "delivered") {
      this.setInput(input, revision, "effective", binding.turn);
      input.receipt.evidence = bodyRef;
    }
    if (input?.receipt.deliveryState === "delivered")
      this.setInput(
        input,
        revision,
        "unknown",
        binding.turn,
        "The turn ended without evidence of a reply to this input.",
      );
    for (const other of data.inputs) {
      if (
        other.receipt.deliveryState === "delivered" &&
        other.receipt.turn &&
        sameTurn(other.receipt.turn, binding.turn)
      )
        this.setInput(
          other,
          revision,
          "unknown",
          binding.turn,
          "The provider did not confirm use of this input.",
        );
    }
    this.recordMilestone(data, binding, {
      phase: event.kind,
      sourceId: event.body?.sourceMessageId ?? binding.sourceMessageId,
      revision,
      observedAt,
      ref: bodyRef,
    });
    return true;
  }

  private recordCompletedConclusion(
    data: TopicControlData,
    turn: ObservedTurn,
    body: { sourceMessageId: string; text: string } | undefined,
    revision: number,
  ): TopicControlEvidenceRef | undefined {
    const text = body?.text.trim();
    if (body && text) {
      const stored = this.addEvidence(data, turn, revision, body.sourceMessageId, text, "body");
      turn.conclusion = {
        resultKind: "final_body",
        delegationId: turn.delegationId,
        turn: turn.turn,
        evidenceRef: stored.ref,
        preview: stored.text.slice(0, 4096),
        verificationGaps: this.evidenceVerificationGaps(stored),
      };
      return stored.ref;
    }
    turn.conclusion ??= {
      resultKind: "missing",
      delegationId: turn.delegationId,
      turn: turn.turn,
      verificationGaps: [
        "No attributable assistant reply was recorded for this turn.",
        unknownVerification,
      ],
    };
    return undefined;
  }

  private addEvidence(
    data: TopicControlData,
    binding: TurnBinding,
    revision: number,
    sourceMessageId: string,
    text: string,
    kind: Evidence["kind"],
  ): Evidence {
    const ref = {
      ...binding.turn,
      evidenceId: this.evidenceId(binding, sourceMessageId, kind, text),
      evidenceRevision: revision,
    };
    const previous = data.evidence.find((item) => item.ref.evidenceId === ref.evidenceId);
    if (previous) return previous;
    const evidence = {
      binding,
      sourceMessageId,
      ref,
      kind,
      text: text.slice(0, kind === "body" ? 64 * 1024 : 4096),
    };
    data.evidence.push(evidence);
    return evidence;
  }

  private evidenceId(
    binding: TurnBinding,
    sourceMessageId: string,
    kind: Evidence["kind"],
    text: string,
  ) {
    return fingerprint([
      binding.scope.workspaceId,
      binding.scope.mainAgentId,
      binding.scope.rootMessageId,
      binding.delegationId,
      binding.turn,
      sourceMessageId,
      kind,
      text,
    ]);
  }

  private findPermission(data: TopicControlData, binding: TurnBinding, sourceRequestId: string) {
    return data.permissions.find(
      (record) =>
        record.sourceRequestId === sourceRequestId && sameBinding(record.binding, binding),
    );
  }

  permissionSettlement(
    binding: TurnBinding,
    sourceRequestId: string,
  ): Promise<PermissionRecord | undefined> {
    return this.store.run(binding.scope.workspaceId, (data) =>
      this.findPermission(data, binding, sourceRequestId),
    );
  }

  async claimPermission(
    binding: TurnBinding,
    sourceRequestId: string,
    choice: string,
    actor: string | undefined,
  ): Promise<void> {
    const claimed = await this.change(binding.scope, (data, revision) => {
      const record = this.findPermission(data, binding, sourceRequestId);
      if (!record || record.state !== "pending") return;
      record.state = "resolving";
      record.choice = choice;
      record.actor = actor;
      record.revision = revision;
      return true;
    });
    if (!claimed) {
      const current = await this.permissionSettlement(binding, sourceRequestId);
      throw new PermissionResponseAdmissionError(
        current?.state === "expired"
          ? "permission_response_expired"
          : "permission_response_rejected",
        "Permission request is no longer available for this response.",
      );
    }
  }

  async finishPermission(
    binding: TurnBinding,
    sourceRequestId: string,
    decision: "allow" | "deny" | "expired" | "unknown" | "rejected",
    observedAt = now(),
  ): Promise<void> {
    await this.change(binding.scope, (data, revision) => {
      const record = this.findPermission(data, binding, sourceRequestId);
      if (!record || record.state === "resolved" || record.state === "expired") return;
      record.revision = revision;
      if (decision === "allow" || decision === "deny") {
        record.state = "resolved";
        record.decision = decision;
        record.resolvedAt = observedAt;
      } else if (decision === "rejected") {
        if (record.state !== "resolving") return;
        record.state = "pending";
        delete record.choice;
        delete record.actor;
      } else {
        record.state = decision;
      }
      if (record.state === "resolved" || record.state === "expired")
        this.recordMilestone(data, binding, {
          phase: record.state === "resolved" ? "permission_resolved" : "permission_expired",
          sourceId: sourceRequestId,
          revision,
          observedAt,
        });
      return true;
    });
  }

  private async topics(scope: WorkspaceScope): Promise<Topic[]> {
    const [threads, delegated, tasks, requirements, origins] = await Promise.all([
      this.deps.threads.listWithAnchors(scope),
      this.deps.manager.topicDelegations?.anchors(scope) ?? [],
      this.deps.listTasks(scope.workspaceId),
      this.deps.manager.topicDelegations?.reportRequirements(scope) ?? [],
      this.deps.manager.topicDelegations?.specialistDeliveryOrigins(scope) ?? [],
    ]);
    const projected = new Map<string, Topic>();
    const roots = new Map<string, WorkspaceTask[]>();
    for (const task of tasks) {
      if (!task.rootMessageId) continue;
      const entries = roots.get(task.rootMessageId) ?? [];
      entries.push(task);
      roots.set(task.rootMessageId, entries);
    }
    const add = (anchor: TopicAnchorSummary, isDelegation: boolean) => {
      const { rootMessageId, taskId, topicKey } = anchor;
      if (!rootMessageId || rootMessageId.length > 507) return;
      const rootTasks = roots.get(rootMessageId) ?? [];
      const currentTask = taskId ? rootTasks.find((task) => task.taskId === taskId) : rootTasks[0];
      if ((taskId && !currentTask) || (!taskId && rootTasks.length > 1)) return;
      if (topicKey !== (taskId ? "task:" + taskId : "msg:" + rootMessageId)) return;
      const key = currentTask ? "task:" + currentTask.taskId : "msg:" + rootMessageId;
      const topic: Topic = projected.get(key) ?? {
        scope: { ...scope, topicKey: key, taskId: currentTask?.taskId, rootMessageId },
        title: anchor.title ?? anchor.leadTitle,
        delegations: [],
        task: currentTask,
        requiredReports: new Set<string>(),
        specialistOrigins: new Map(),
        promotedMainTurns: [],
        allowRootAlias: rootTasks.length <= 1,
      };
      // Only immutable records admitted by the delivery store can create control targets.
      if (isDelegation) topic.delegations.push(...(anchor.delegations ?? []));
      projected.set(key, topic);
    };
    for (const anchor of threads.anchors) add(anchor, false);
    for (const anchor of delegated) add(anchor, true);
    const replacements = new Set(
      requirements.flatMap((requirement) =>
        requirement.replacesDelegationMessageId
          ? [
              fingerprint([
                requirement.rootMessageId,
                requirement.taskId,
                requirement.replacesDelegationMessageId,
              ]),
            ]
          : [],
      ),
    );
    for (const topic of projected.values()) {
      const admitted = new Set(topic.delegations.map((entry) => this.delegationId(topic, entry)));
      this.attachSpecialistOrigins(topic, admitted, origins, replacements);
      for (const requirement of requirements) {
        if (
          requirement.rootMessageId !== topic.scope.rootMessageId ||
          replacements.has(
            fingerprint([requirement.rootMessageId, requirement.taskId, requirement.messageId]),
          )
        )
          continue;
        const id = delegationIdentity(
          scope.workspaceId,
          requirement.serverId,
          requirement.agentId,
          requirement.messageId,
        );
        if (admitted.has(id)) topic.requiredReports.add(id);
      }
    }
    return [...projected.values()].sort((a, b) => a.scope.topicKey.localeCompare(b.scope.topicKey));
  }

  private attachSpecialistOrigins(
    topic: Topic,
    admitted: Set<string>,
    origins: Awaited<
      ReturnType<NonNullable<AgentManager["topicDelegations"]>["specialistDeliveryOrigins"]>
    >,
    replacements: Set<string>,
  ): void {
    for (const origin of origins) {
      if (
        origin.rootMessageId !== topic.scope.rootMessageId ||
        origin.taskId !== topic.scope.taskId
      )
        continue;
      const id = delegationIdentity(
        topic.scope.workspaceId,
        origin.serverId,
        origin.agentId,
        origin.messageId,
      );
      if (!admitted.has(id)) continue;
      if (origin.promotedMainTurn) topic.promotedMainTurns.push(origin.mainTurn);
      topic.specialistOrigins.set(id, {
        ...origin,
        replaced: replacements.has(
          fingerprint([origin.rootMessageId, origin.taskId, origin.messageId]),
        ),
      });
    }
  }

  private async resolveTopic(request: TopicControlScope): Promise<Topic | undefined> {
    return (
      await this.topics({ workspaceId: request.workspaceId, mainAgentId: request.mainAgentId })
    ).find((topic) => scopeMatches(request, topic));
  }

  private delegationId(topic: Topic, entry: Delegation) {
    return delegationIdentity(
      topic.scope.workspaceId,
      entry.serverId,
      entry.agentId,
      entry.messageId,
    );
  }

  private mainId(topic: Topic) {
    const { workspaceId, mainAgentId, rootMessageId } = topic.scope;
    return delegationIdentity(workspaceId, this.deps.serverId, mainAgentId, rootMessageId);
  }

  private getTarget(topic: Topic, id: string) {
    if (id === this.mainId(topic))
      return { targetServerId: this.deps.serverId, targetAgentId: topic.scope.mainAgentId };
    const entry = topic.delegations.find((item) => this.delegationId(topic, item) === id);
    return entry ? { targetServerId: entry.serverId, targetAgentId: entry.agentId } : undefined;
  }

  private async localTarget(topic: Topic, id: string) {
    const recipient = this.getTarget(topic, id);
    if (!recipient || recipient.targetServerId !== this.deps.serverId) return;
    const { targetAgentId } = recipient;
    const live = this.deps.manager.getAgent(targetAgentId);
    const stored = await this.deps.storage.get(targetAgentId);
    if (
      !live ||
      stored?.archivedAt ||
      live.internal ||
      live.workspaceId !== topic.scope.workspaceId ||
      (targetAgentId !== topic.scope.mainAgentId &&
        !isLocalTaskChild(live.labels, topic.scope.mainAgentId, this.deps.serverId))
    )
      return;
    const generation = this.deps.manager.getTopicSessionGeneration(targetAgentId);
    if (!generation) return;
    const binding = this.deps.manager.getActiveTopicControlTurn(targetAgentId);
    const active = binding && targetMatches(binding, topic, id) ? binding : undefined;
    return { recipient, generation, active };
  }

  private async implicitTarget(topic: Topic): Promise<string> {
    const { task } = topic;
    if (task?.leadAgentId) {
      const candidates = topic.delegations.filter(
        (entry) =>
          entry.agentId === task.leadAgentId &&
          entry.serverId === (task.leadServerId ?? this.deps.serverId),
      );
      if (candidates.length === 1) {
        const id = this.delegationId(topic, candidates[0]!);
        if (await this.localTarget(topic, id)) return id;
      }
    }
    return this.mainId(topic);
  }

  private async route(
    request: Request<"workspace.topic.control.target.resolve.request">,
    access: TopicControlAccess,
  ): Promise<RouteResult> {
    const topic = await this.resolveTopic(request);
    if (!topic) return { status: "unavailable" };
    const delegationId = request.explicitDelegationId ?? (await this.implicitTarget(topic));
    const target = await this.localTarget(topic, delegationId);
    if (!access.canRead()) return { status: "denied" };
    if (!target) return { status: "target_changed" };
    const allowedIntents: Intent[] = ["queue"];
    if (target.active) {
      allowedIntents.push("interrupt_confirmed");
      if (
        this.deps.manager.canSteer(target.recipient.targetAgentId) &&
        !this.deps.manager.getPendingPermissions(target.recipient.targetAgentId).length
      )
        allowedIntents.push("steer");
    }
    if (!allowedIntents.includes(request.intent)) return { status: "target_changed" };
    const route: Route = {
      status: "resolved",
      scope: topic.scope,
      delegationId,
      recipient: target.recipient,
      routeRevision: randomUUID(),
      turn: target.active?.turn,
      allowedIntents,
    };
    const currentTime = Date.now();
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt <= currentTime || !grant.access.canRead()) this.grants.delete(key);
    }
    if (this.grants.size >= 4096) this.grants.delete(this.grants.keys().next().value!);
    this.grants.set(route.routeRevision, {
      access,
      route,
      generation: target.generation,
      intent: request.intent,
      implicit: request.explicitDelegationId === undefined,
      expiresAt: currentTime + 5 * 60 * 1000,
    });
    return route;
  }

  private permissionView(
    record: PermissionRecord,
    access: TopicControlAccess,
  ): TopicControlPermissionView {
    const { delegationId, turn } = record.binding;
    const { sourceRequestId, requestedAt, revision } = record;
    const identity = { delegationId, turn, sourceRequestId, requestedAt, revision };
    if (access.canWrite() && record.state === "resolved" && record.decision && record.resolvedAt)
      return {
        ...identity,
        visibility: "decision",
        state: "resolved",
        decision: record.decision,
        resolvedAt: record.resolvedAt,
      };
    let state = record.state;
    if (state === "pending" || state === "resolving") {
      const current = this.deps.manager.getActiveTopicControlTurn(turn.targetAgentId);
      if (!current || !sameBinding(current, record.binding))
        state = state === "pending" ? "expired" : "unknown";
      else if (state === "pending" && access.canWrite()) {
        const request = this.deps.manager
          .getPendingPermissions(turn.targetAgentId)
          .find(({ id }) => id === sourceRequestId);
        const actions = request ? cardPermissionActions(request) : [];
        if (request && actions.length)
          return {
            ...identity,
            visibility: "actionable",
            state: "pending",
            request: permissionRequestForCard(request),
            actions,
          };
      }
    }
    return { ...identity, visibility: "status_only", state };
  }

  private view(
    topic: Topic,
    data: TopicControlData,
    access: TopicControlAccess,
    items: WorkspaceDurableItem[],
  ): TopicControlView {
    const turns = data.turns.filter((turn) => targetMatches(turn, topic, turn.delegationId));
    const permissions = data.permissions
      .filter((record) => targetMatches(record.binding, topic, record.binding.delegationId))
      .map((record) => this.permissionView(record, access));
    const delegations = topic.delegations.map((entry) =>
      this.projectDelegation(topic, entry, turns, permissions, data.evidence),
    );
    const reports = topic.delegations
      .filter((entry) => topic.requiredReports.has(this.delegationId(topic, entry)))
      .sort(
        (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.messageId.localeCompare(b.messageId),
      )
      .map((entry) => this.projectReport(topic, entry, data.evidence));
    const main = turns.findLast((turn) => turn.delegationId === this.mainId(topic));
    if (main) {
      const { targetAgentId, targetServerId } = main.turn;
      const active = this.deps.manager.getActiveTopicControlTurn(targetAgentId);
      delegations.unshift({
        delegationId: main.delegationId,
        recipient: { targetAgentId, targetServerId },
        state:
          main.state === "running" && (!active || !sameBinding(main, active))
            ? "unknown"
            : main.state,
        turn: main.turn,
        conclusion: this.projectConclusion(main.conclusion, data.evidence),
      });
    }
    const acceptance = this.acceptance(topic, turns, items, data);
    return {
      scope: topic.scope,
      revision: data.revision,
      delegations: delegations.slice(0, 32),
      inputs: !access.canWrite()
        ? []
        : newest(
            data.inputs.filter(
              (entry) => entry.owner === access.owner && inTopic(entry.scope, topic),
            ),
          ).map((input) => this.visibleInputReceipt(input)),
      permissions: newest(permissions),
      milestones: this.projectMilestones(topic, data, access, reports),
      reportCoverage: {
        revision: data.revision,
        required: reports.length,
        received: reports.filter(({ state }) => state === "received").length,
        reports: reports.slice(0, 32),
      },
      acceptance,
      currentSpecialistDelivery: this.currentSpecialistDelivery(topic, data, turns, main),
    };
  }

  private projectMilestones(
    topic: Topic,
    data: TopicControlData,
    access: TopicControlAccess,
    reports: Report[],
  ): TopicControlView["milestones"] {
    const milestones: TopicControlView["milestones"] = [];
    const waiting = reports.some(({ state }) => state === "pending");
    const completedReports = new Set(
      reports.flatMap(({ state, evidenceRef }) =>
        state === "received" && evidenceRef ? [evidenceRef.evidenceId] : [],
      ),
    );
    let showedReportWait = false;
    // Records are appended in revision order. At the same revision, show the last event first.
    for (let index = (data.milestones?.length ?? 0) - 1; index >= 0; index--) {
      const milestone = data.milestones![index]!;
      const { binding, phase, observedAt, ref } = milestone;
      if (
        !targetMatches(binding, topic, binding.delegationId) ||
        !this.canReadMilestone(milestone, access)
      )
        continue;
      const entry = {
        delegationId: binding.delegationId,
        turn: binding.turn,
        observedAt,
        evidenceRef: ref,
      };
      if (
        waiting &&
        !showedReportWait &&
        phase === "report_received" &&
        completedReports.has(ref.evidenceId)
      ) {
        // Coverage is live, but the reference and time belong to the last confirmed report.
        milestones.push({
          ...entry,
          phase: "waiting_reports",
          summary: "Waiting for other reports.",
        });
        showedReportWait = true;
      }
      milestones.push({ ...entry, phase, summary: topicMilestoneSummaries[phase] });
      if (milestones.length >= milestoneLimit) break;
    }
    return milestones.slice(0, milestoneLimit);
  }

  private canReadMilestone(milestone: TopicMilestone, access: TopicControlAccess): boolean {
    return milestone.owner === undefined || (milestone.owner === access.owner && access.canWrite());
  }

  private currentSpecialistDelivery(
    topic: Topic,
    data: TopicControlData,
    turns: TopicControlData["turns"],
    main: TopicControlData["turns"][number] | undefined,
  ): SpecialistDelivery | undefined {
    if (
      !main ||
      (main.scope.taskId !== topic.scope.taskId && !isPromotedMainTurn(main, topic)) ||
      main.turn.targetAgentId !== topic.scope.mainAgentId ||
      main.turn.targetServerId !== this.deps.serverId ||
      (main.conclusion && "evidenceRef" in main.conclusion)
    )
      return;
    const activeMain = this.deps.manager.getActiveTopicControlTurn(main.turn.targetAgentId);
    if (
      activeMain &&
      targetMatches(activeMain, topic, main.delegationId) &&
      !sameTurn(activeMain.turn, main.turn)
    )
      return;
    const matches = turns.flatMap((turn) => {
      const origin = topic.specialistOrigins.get(turn.delegationId);
      const { conclusion } = turn;
      if (
        !origin ||
        origin.replaced ||
        !sameTurn(main.turn, origin.mainTurn) ||
        turn.turn.turnId !== origin.turnId ||
        turn.sourceMessageId !== origin.messageId ||
        !conclusion ||
        !("evidenceRef" in conclusion) ||
        !data.evidence.some(
          (item) =>
            item.text &&
            item.reportState !== "blocked" &&
            item.ref.evidenceId === conclusion.evidenceRef.evidenceId &&
            item.ref.evidenceRevision === conclusion.evidenceRef.evidenceRevision &&
            sameBinding(item.binding, turn),
        )
      )
        return [];
      return [{ delegationId: turn.delegationId, turn: turn.turn, conclusion }];
    });
    const best = matches.sort(
      (a, b) =>
        b.conclusion.evidenceRef.evidenceRevision - a.conclusion.evidenceRef.evidenceRevision ||
        a.delegationId.localeCompare(b.delegationId),
    )[0];
    if (!best) return;
    return {
      ...best,
      mainTurn: main.turn,
      conclusion: this.projectConclusion(best.conclusion, data.evidence)!,
    };
  }

  private projectDelegation(
    topic: Topic,
    entry: Delegation,
    turns: TopicControlData["turns"],
    permissions: TopicControlPermissionView[],
    evidence: Evidence[],
  ): ProjectedDelegation {
    const delegationId = this.delegationId(topic, entry);
    const recipient = this.getTarget(topic, delegationId)!;
    const observed = turns.findLast((turn) => turn.delegationId === delegationId);
    const fallback = {
      queued: "queued",
      running: "unknown",
      ended: "completed",
      completed: "completed",
      interrupted: "stopped",
      error: "failed",
    } as const;
    let state: ProjectedDelegation["state"] = observed?.state ?? fallback[entry.status];
    if (observed?.state === "running") {
      const active = this.deps.manager.getActiveTopicControlTurn(recipient.targetAgentId);
      if (!active || !sameBinding(observed, active)) state = "unknown";
      else if (
        permissions.some(
          (permission) =>
            permission.state === "pending" &&
            permission.delegationId === delegationId &&
            sameTurn(permission.turn, observed.turn),
        )
      )
        state = "waiting_permission";
    }
    return {
      delegationId,
      recipient,
      state,
      turn: observed?.turn,
      conclusion: this.projectConclusion(observed?.conclusion, evidence),
    };
  }

  private projectReport(topic: Topic, entry: Delegation, evidence: Evidence[]): Report {
    const delegationId = this.delegationId(topic, entry);
    const recipient = { targetAgentId: entry.agentId, targetServerId: entry.serverId };
    const report = evidence.findLast(
      (item) => item.reportState && targetMatches(item.binding, topic, delegationId),
    );
    if (report?.reportState)
      return {
        delegationId,
        recipient,
        state: report.reportState,
        evidenceRef: report.text ? report.ref : undefined,
        sourceMessageId: report.sourceMessageId,
        artifacts: report.artifacts?.map(({ kind, label, evidenceRef }) => ({
          kind,
          label,
          evidenceRef,
        })),
      };
    if (entry.status === "interrupted") return { delegationId, recipient, state: "cancelled" };
    if (entry.status === "ended" || entry.status === "error")
      return { delegationId, recipient, state: "ended_without_report" };
    return { delegationId, recipient, state: "pending" };
  }

  private acceptance(
    topic: Topic,
    turns: TopicControlData["turns"],
    items: WorkspaceDurableItem[],
    data: TopicControlData,
  ): TopicControlView["acceptance"] {
    const availableItems = items.filter(
      (item) =>
        item.kind === "acceptance" &&
        (item.taskId === undefined || item.taskId === topic.scope.taskId) &&
        (item.topicKey === topic.scope.topicKey ||
          ((topic.allowRootAlias || item.taskId === topic.scope.taskId) &&
            (item.topicKey === `msg:${topic.scope.rootMessageId}` ||
              item.rootMessageId === topic.scope.rootMessageId))) &&
        (item.rootMessageId === undefined || item.rootMessageId === topic.scope.rootMessageId) &&
        item.status !== "expired",
    );
    const eligible = turns.flatMap((turn) => {
      const conclusion = turn.conclusion;
      if (!conclusion || !("evidenceRef" in conclusion)) return [];
      const item = availableItems.findLast(
        (candidateItem) =>
          candidateItem.sourceAgentId === turn.turn.targetAgentId &&
          candidateItem.sourceTurnId === turn.turn.turnId &&
          turns.filter(
            (candidate) =>
              candidate.turn.targetAgentId === candidateItem.sourceAgentId &&
              candidate.turn.turnId === candidateItem.sourceTurnId,
          ).length === 1,
      );
      if (
        !item ||
        this.isSupersededAcceptance(data, turn, this.acceptanceTaskId(item), "approval") ||
        !this.acceptancePinMatches(data, item, turn)
      )
        return [];
      return [{ item, conclusion }];
    });
    const target = eligible.at(-1);
    if (!target) return { state: "not_requested" };
    const { item, conclusion } = target;
    const fields = {
      decisionItemId: item.requestId,
      decisionRevision: item.revision,
      delivery: conclusion.evidenceRef,
    };
    if (item.status === "pending") return { state: "awaiting_acceptance", ...fields };
    if (item.status === "decided")
      return {
        state: item.decision === "approve" ? "accepted" : "changes_requested",
        ...fields,
        resolvedAt: item.decidedAt,
      };
    return { state: "not_requested" };
  }

  private acceptanceEvidence(data: TopicControlData, origin: TurnBinding, persist = false) {
    const turn = data.turns.find((candidate) => sameBinding(candidate, origin));
    const live = this.deps.manager.getCurrentTopicControlBody(origin);
    if (live) {
      const text = live.text.trim();
      const id = this.evidenceId(origin, live.sourceMessageId, "body", text);
      const matching = data.evidence.find(({ ref }) => ref.evidenceId === id);
      if (matching) return matching.ref;
      if (persist)
        return this.addEvidence(data, origin, data.revision + 1, live.sourceMessageId, text, "body")
          .ref;
      return;
    }
    const conclusion = turn?.conclusion;
    return conclusion && "evidenceRef" in conclusion ? conclusion.evidenceRef : null;
  }

  private acceptancePinMatches(
    data: TopicControlData,
    item: WorkspaceDurableItem,
    origin: TurnBinding,
  ) {
    const pin = data.acceptancePins?.find(([id]) => id === item.requestId);
    if (!pin) return true;
    const expected = pin[1];
    const current = this.acceptanceEvidence(data, origin);
    return expected === null
      ? current === null
      : current?.evidenceId === expected.evidenceId &&
          current.evidenceRevision === expected.evidenceRevision;
  }

  captureAcceptance(
    source: AcceptanceSource,
    create: (disposition?: "superseded") => Promise<WorkspaceDurableItem>,
  ): Promise<WorkspaceDurableItem> {
    return this.store.run(source.workspaceId, async (data, write) => {
      const origins = this.acceptanceOrigins(data, source);
      if (origins.length > 1) throw new TopicDecisionError("The source delivery is ambiguous.");
      const origin = origins[0];
      if (origin && this.isSupersededAcceptance(data, origin, this.acceptanceTaskId(source)))
        return create("superseded");
      if (!origin || data.acceptancePins?.some(([id]) => id === source.requestId)) return create();
      const observed = this.acceptanceEvidence(data, origin, true) ?? null;
      const pin: [string, TopicControlEvidenceRef | null] = [source.requestId, observed];
      (data.acceptancePins ??= []).push(pin);
      data.revision += 1;
      await write();
      return create();
    });
  }

  private acceptanceTaskId(source: AcceptanceSource): string | undefined {
    return (
      source.taskId ?? (source.topicKey?.startsWith("task:") ? source.topicKey.slice(5) : undefined)
    );
  }

  private acceptanceOrigins(
    data: TopicControlData,
    source: AcceptanceSource,
    scope?: TopicControlScope,
  ): ObservedTurn[] {
    const taskId = this.acceptanceTaskId(source);
    if (source.topicKey?.startsWith("task:") && source.topicKey !== `task:${taskId}`) return [];
    return data.turns.filter((binding) => {
      const address = binding.scope;
      return (
        this.sameAcceptanceSource(source, binding) &&
        (source.rootMessageId === undefined || source.rootMessageId === address.rootMessageId) &&
        (source.topicKey === undefined ||
          source.topicKey === `msg:${address.rootMessageId}` ||
          (taskId !== undefined && source.topicKey === `task:${taskId}`)) &&
        (taskId === undefined || address.taskId === undefined || address.taskId === taskId) &&
        (!scope ||
          (scope.workspaceId === address.workspaceId &&
            scope.mainAgentId === address.mainAgentId &&
            scope.rootMessageId === address.rootMessageId &&
            (address.taskId === undefined || address.taskId === scope.taskId)))
      );
    });
  }

  private sameAcceptanceSource(source: AcceptanceSource, { scope, turn }: TurnBinding): boolean {
    return (
      scope.workspaceId === source.workspaceId &&
      turn.targetServerId === this.deps.serverId &&
      turn.targetAgentId === source.sourceAgentId &&
      turn.turnId === source.sourceTurnId
    );
  }

  private isSupersededAcceptance(
    data: TopicControlData,
    origin: ObservedTurn,
    taskId?: string,
    purpose: "expiry" | "approval" = "expiry",
  ): boolean {
    const position = data.turns.indexOf(origin);
    if (position === -1) return false;
    // A topic can also contain Main Control turns with a synthetic delegation ID.
    // Expiry needs a recorded dispatch, even when a follow-up keeps only its receipt.
    if (
      purpose === "expiry" &&
      (!this.isDelegationDelivery(data, origin) ||
        !data.turns.some(
          (record, index) =>
            index <= position &&
            this.sameAcceptanceDelegation(record, origin) &&
            this.hasDispatchIdentity(record) &&
            this.matchesReplacementTask(
              record.scope.taskId,
              origin.scope.taskId,
              taskId,
              "approval",
            ),
        ))
    )
      return false;
    return data.turns
      .slice(position + 1)
      .some(
        (replacement) =>
          this.sameAcceptanceDelegation(replacement, origin) &&
          !sameTurn(replacement.turn, origin.turn) &&
          this.matchesReplacementTask(
            origin.scope.taskId,
            replacement.scope.taskId,
            taskId,
            purpose,
          ) &&
          replacement.conclusion &&
          "evidenceRef" in replacement.conclusion &&
          (purpose === "approval" || this.isDelegationDelivery(data, replacement)),
      );
  }

  private sameAcceptanceDelegation(a: TurnBinding, b: TurnBinding): boolean {
    return (
      a.delegationId === b.delegationId &&
      a.turn.targetAgentId === b.turn.targetAgentId &&
      a.turn.targetServerId === b.turn.targetServerId &&
      a.scope.workspaceId === b.scope.workspaceId &&
      a.scope.mainAgentId === b.scope.mainAgentId &&
      a.scope.rootMessageId === b.scope.rootMessageId
    );
  }

  private hasDispatchIdentity({
    scope,
    turn,
    delegationId,
    delegationMessageId,
  }: TurnBinding): boolean {
    return (
      delegationMessageId !== undefined &&
      delegationId ===
        delegationIdentity(
          scope.workspaceId,
          turn.targetServerId,
          turn.targetAgentId,
          delegationMessageId,
        )
    );
  }

  private isDelegationDelivery(data: TopicControlData, delivery: ObservedTurn): boolean {
    if (this.hasDispatchIdentity(delivery)) return true;
    // Promoting a root to a task can leave the dispatch on the old scope. The
    // authenticated topic follow-up still records exactly where the input landed.
    return (
      delivery.operationId !== undefined &&
      data.inputs.some(
        ({ scope, receipt }) =>
          receipt.operationId === delivery.operationId &&
          receipt.delegationId === delivery.delegationId &&
          receipt.deliveryState === "effective" &&
          receipt.turn !== undefined &&
          sameTurn(receipt.turn, delivery.turn) &&
          scope.workspaceId === delivery.scope.workspaceId &&
          scope.mainAgentId === delivery.scope.mainAgentId &&
          scope.rootMessageId === delivery.scope.rootMessageId &&
          scope.taskId === delivery.scope.taskId,
      )
    );
  }

  private matchesReplacementTask(
    original: string | undefined,
    replacement: string | undefined,
    expected: string | undefined,
    purpose: "expiry" | "approval",
  ): boolean {
    if (original !== undefined && replacement !== undefined && original !== replacement)
      return false;
    const observed = replacement ?? original;
    // Keep refusing stale approvals for older turns that lack task attribution.
    return (
      expected === undefined ||
      observed === expected ||
      (purpose === "approval" && observed === undefined)
    );
  }

  reconcileSupersededAcceptances(workspaceId: string): Promise<void> {
    const expire = this.deps.expireSupersededAcceptances;
    if (this.closed || !expire) return Promise.resolve();
    // Keep approval and expiry ordered against the same committed topic snapshot.
    return this.store.run(workspaceId, (data) =>
      expire(workspaceId, (item) => {
        const origins = this.acceptanceOrigins(data, item);
        const origin = origins[0];
        return (
          origins.length === 1 &&
          !!origin &&
          this.isSupersededAcceptance(data, origin, this.acceptanceTaskId(item))
        );
      }),
    );
  }

  private scheduleAcceptanceReconciliation(workspaceId: string): void {
    void this.reconcileSupersededAcceptances(workspaceId).catch((err) =>
      this.deps.logger.warn({ err, workspaceId }, "Could not expire superseded acceptances"),
    );
  }

  withCurrentAcceptance<T>(
    item: WorkspaceDurableItem,
    commit: (assertEvidenceCurrent: () => void) => Promise<T>,
    scope?: TopicControlScope,
    approve = true,
  ): Promise<T> {
    return this.store.run(item.workspaceId, (data) => {
      const origins = this.acceptanceOrigins(data, item, scope);
      if (!origins.length && data.turns.some((turn) => this.sameAcceptanceSource(item, turn)))
        throw new TopicDecisionError("The delivery changed. Refresh it before deciding.");
      // Legacy items can predate the control record. Existing item and task version
      // checks still protect them in the original acceptance path.
      const origin = origins[0];
      // The observation store is locked by this decision. Compare the manager's
      // same-turn timeline directly so queued observations cannot hide a change.
      const initialBody = origin && this.deps.manager.getCurrentTopicControlBody(origin);
      const assertEvidenceCurrent = () => {
        const body = origin && this.deps.manager.getCurrentTopicControlBody(origin);
        if (
          origins.length > 1 ||
          (origin &&
            (body?.text !== initialBody?.text ||
              body?.sourceMessageId !== initialBody?.sourceMessageId ||
              this.isSupersededAcceptance(data, origin, this.acceptanceTaskId(item), "approval") ||
              !this.acceptancePinMatches(data, item, origin)))
        )
          throw new TopicDecisionError("The delivery changed. Refresh it before deciding.");
      };
      if (
        approve &&
        origin &&
        item.evidence.some(({ type }) => type === "file") &&
        data.permissions.some(
          (permission) =>
            permission.unreviewableFileChange && sameBinding(permission.binding, origin),
        )
      )
        throw new DurableItemEvidenceError();
      assertEvidenceCurrent();
      return commit(assertEvidenceCurrent);
    });
  }

  private async resumeQueue(scope: WorkspaceScope, access: TopicControlAccess): Promise<void> {
    if (!access.canWrite()) return;
    const pending = await this.store.run(scope.workspaceId, (data) =>
      data.inputs.filter(
        (input) =>
          input.intent === "queue" &&
          !input.claimed &&
          input.receipt.deliveryState === "queued" &&
          input.scope.mainAgentId === scope.mainAgentId &&
          input.owner === access.owner,
      ),
    );
    if (!access.canWrite()) return;
    for (const entry of pending) {
      const previous = this.queueAccess.get(entry.receipt.operationId);
      if (!previous?.canWrite()) this.queueAccess.set(entry.receipt.operationId, access);
      this.waiting.set(scope.workspaceId, entry.scope);
    }
    if (pending.length) this.wake(scope.workspaceId);
  }

  private async reconcileDelivered(
    scope: WorkspaceScope,
    access: TopicControlAccess,
  ): Promise<void> {
    if (!access.canWrite()) return;
    const pending = await this.store.run(scope.workspaceId, (data) =>
      data.inputs.filter(
        (input) =>
          input.scope.mainAgentId === scope.mainAgentId &&
          input.owner === access.owner &&
          input.receipt.deliveryState === "delivered" &&
          !this.queueAccess.has(input.receipt.operationId) &&
          input.receipt.reason !== unconfirmedInput,
      ),
    );
    for (const input of pending) {
      if (!access.canWrite()) return;
      const { receipt } = input;
      if (this.reconcilingInputs.has(receipt.operationId)) continue;
      const active = this.deps.manager.getActiveTopicControlTurn(receipt.recipient.targetAgentId);
      if (active && receipt.turn && sameTurn(active.turn, receipt.turn)) continue;
      this.reconcilingInputs.add(receipt.operationId);
      try {
        const candidates = await this.store.run(scope.workspaceId, (data) =>
          data.turns.filter(
            (turn) =>
              receipt.turn &&
              sameTurn(turn.turn, receipt.turn) &&
              turn.operationId === receipt.operationId &&
              turn.delegationId === receipt.delegationId &&
              turn.scope.mainAgentId === input.scope.mainAgentId &&
              turn.scope.rootMessageId === input.scope.rootMessageId &&
              turn.scope.taskId === input.scope.taskId,
          ),
        );
        const binding =
          candidates.length === 1 && input.intent === "queue" ? candidates[0] : undefined;
        const body =
          binding &&
          (binding.inputReply ??
            (await this.deps.manager.readTopicInputReply(binding).catch((error: unknown) => {
              this.deps.logger.warn(
                { err: error, operationId: receipt.operationId },
                "Could not read delivered topic input",
              );
              return undefined;
            })));
        if (!access.canWrite()) return;
        await this.change(input.scope, (data, revision) => {
          if (!access.canWrite()) return;
          const current = data.inputs.find(
            (entry) => entry.receipt.operationId === receipt.operationId,
          );
          if (current?.receipt.deliveryState !== "delivered") return;
          if (body && binding) {
            const evidence = this.addEvidence(
              data,
              binding,
              revision,
              body.sourceMessageId,
              body.text,
              "body",
            );
            this.setInput(current, revision, "effective", binding.turn);
            current.receipt.evidence = evidence.ref;
          } else if (current.receipt.reason !== unconfirmedInput) {
            this.setInput(current, revision, "delivered", receipt.turn, unconfirmedInput);
          } else return;
          return true;
        });
      } finally {
        this.reconcilingInputs.delete(receipt.operationId);
      }
    }
  }

  private async list(
    request: Request<"workspace.topic.control.list.request">,
    access: TopicControlAccess,
  ): Promise<Result<"workspace.topic.control.list.response">> {
    const { workspaceId, mainAgentId, topicKey } = request;
    await this.reconcileDelivered({ workspaceId, mainAgentId }, access);
    await this.resumeQueue({ workspaceId, mainAgentId }, access);
    const [topics, items] = await Promise.all([
      this.topics({ workspaceId, mainAgentId }),
      this.deps.listItems(workspaceId),
    ]);
    const selected = topicKey
      ? topics.filter((topic) => scopeMatches({ workspaceId, mainAgentId, topicKey }, topic))
      : topics;
    return this.store.run(workspaceId, (data) => {
      if (!access.canRead()) return { status: "denied" };
      const unlocatedPermissions = this.unlocatedPermissions({ workspaceId, mainAgentId }, data);
      const page = this.listPage(request, access, data.revision, selected, unlocatedPermissions);
      if (!page) return { status: "stale_cursor" };
      return {
        status: "ok",
        snapshot: {
          workspaceId,
          mainAgentId,
          snapshotEpoch: this.epoch,
          revision: data.revision,
          topics: selected
            .slice(page.offset, page.next)
            .map((topic) => this.view(topic, data, access, items)),
          nextCursor: page.nextCursor,
          unlocatedPermissions: unlocatedPermissions.slice(page.offset, page.next),
        },
      };
    });
  }

  private listPage(
    { workspaceId, mainAgentId, topicKey, cursor }: Request<"workspace.topic.control.list.request">,
    access: TopicControlAccess,
    revision: number,
    topics: Topic[],
    unlocated: UnlocatedPermission[],
  ) {
    if (topicKey) return cursor ? undefined : { offset: 0, next: pageSize, nextCursor: null };
    let sourceId = this.listSources.get(access.source);
    if (!sourceId) {
      sourceId = randomUUID();
      this.listSources.set(access.source, sourceId);
    }
    const version = fingerprint([
      this.epoch,
      revision,
      workspaceId,
      mainAgentId,
      access.owner,
      sourceId,
      access.canWrite(),
      topics.map(({ scope }) => scope.topicKey),
      unlocated,
    ]);
    const length = Math.max(topics.length, unlocated.length);
    const offset = cursor ? Number(cursor.split(":")[1]) : 0;
    if (
      cursor &&
      (!Number.isSafeInteger(offset) ||
        offset < pageSize ||
        offset % pageSize !== 0 ||
        offset >= length ||
        cursor !== `${version}:${offset}`)
    )
      return;
    const next = offset + pageSize;
    return { offset, next, nextCursor: next < length ? `${version}:${next}` : null };
  }

  private async evidence(
    request: Request<"workspace.topic.control.evidence.get.request">,
    access: TopicControlAccess,
  ): Promise<Result<"workspace.topic.control.evidence.get.response">> {
    const topic = await this.resolveTopic(request);
    if (!topic || request.cursor) return { status: "unavailable" };
    return this.store.run(request.workspaceId, async (data) => {
      if (!access.canRead()) return { status: "denied" };
      const records = data.evidence.filter(
        (item) =>
          targetMatches(item.binding, topic, request.delegationId) && sameTurn(item.ref, request),
      );
      const matchesRef = (ref: TopicControlEvidenceRef) =>
        ref.evidenceId === request.evidenceId && ref.evidenceRevision === request.evidenceRevision;
      const record = records.find(({ ref }) => matchesRef(ref));
      if (!record) {
        const storedArtifact = records
          .flatMap(({ artifacts }) => artifacts ?? [])
          .find(({ evidenceRef }) => matchesRef(evidenceRef));
        if (storedArtifact) {
          const artifact = await this.store.readReportArtifact(storedArtifact);
          if (!access.canRead()) return { status: "denied" };
          if (!artifact) return { status: "unavailable" };
          const entry = artifact.kind === "screenshot" ? { ...artifact, text: "" } : artifact;
          return {
            status: "ok",
            scope: topic.scope,
            delegationId: request.delegationId,
            evidenceRef: storedArtifact.evidenceRef,
            nextCursor: null,
            content: { kind: "entries", entries: [entry] },
          };
        }
        const milestone = data.milestones?.find(
          (item) =>
            item.key === request.evidenceId &&
            item.ref.evidenceId === request.evidenceId &&
            item.revision === request.evidenceRevision &&
            sameTurn(item.binding.turn, request) &&
            targetMatches(item.binding, topic, request.delegationId) &&
            this.canReadMilestone(item, access),
        );
        if (!milestone) return { status: "unavailable" };
        return {
          status: "ok",
          scope: topic.scope,
          delegationId: request.delegationId,
          evidenceRef: milestone.ref,
          nextCursor: null,
          content: {
            kind: "entries",
            entries: [
              { label: "Event", text: topicMilestoneSummaries[milestone.phase] },
              { label: "Observed at", text: milestone.observedAt },
            ],
          },
        };
      }
      const { kind, text } = record;
      return {
        status: "ok",
        scope: topic.scope,
        delegationId: request.delegationId,
        evidenceRef: record.ref,
        nextCursor: null,
        content:
          kind === "body"
            ? { kind, text }
            : {
                kind,
                text,
                verificationGaps: this.evidenceVerificationGaps(record),
              },
      };
    });
  }

  private setInput(
    input: InputRecord,
    revision: number,
    state: InputRecord["receipt"]["deliveryState"],
    turn?: TopicControlTurn,
    reason?: string,
  ) {
    input.receipt = {
      ...input.receipt,
      deliveryState: state,
      turn,
      reason,
      revision,
      updatedAt: now(),
    };
    if (state !== "queued") input.input = undefined;
  }

  private markInputDelivered(
    data: TopicControlData,
    input: InputRecord,
    binding: TurnBinding,
    revision: number,
    observedAt: string,
  ): void {
    this.setInput(input, revision, "delivered", binding.turn);
    this.recordMilestone(data, binding, {
      phase: "input_delivered",
      sourceId: input.receipt.operationId,
      owner: input.owner,
      revision,
      observedAt,
    });
  }

  private visibleInputReceipt({ receipt, claimed }: InputRecord): InputRecord["receipt"] {
    if (claimed && receipt.deliveryState === "queued" && !this.queueAccess.has(receipt.operationId))
      return { ...receipt, deliveryState: "unknown" };
    return receipt;
  }

  private async input(request: InputRequest, access: TopicControlAccess): Promise<InputResult> {
    const topic = await this.resolveTopic(request);
    if (!topic) return { status: "target_changed" };
    const {
      requestId: _requestId,
      routeRevision,
      topicKey: _topicKey,
      taskId: _taskId,
      rootMessageId: _root,
      ...payload
    } = request;
    const digest = fingerprint([
      topic.scope.rootMessageId,
      { ...payload, text: request.text?.trim() },
    ]);
    if (request.intent === "interrupt_confirmed") {
      return this.action(topic, access, request.clientMessageId, digest, async () => {
        const grant = this.validGrant(routeRevision, topic, request, access);
        if (!grant) return { status: "target_changed" };
        const input = await this.store.run(request.workspaceId, (data) =>
          data.inputs.find(
            ({ receipt, owner, scope }) =>
              owner === access.owner &&
              inTopic(scope, topic) &&
              receipt.operationId === request.queuedOperationId &&
              receipt.delegationId === request.delegationId,
          ),
        );
        if (!input?.input || input.claimed || input.receipt.deliveryState !== "queued")
          return { status: "target_changed" };
        const active = await this.matchesExpected(topic, request);
        if (!active || active.turn.sessionGeneration !== grant.generation)
          return { status: "target_changed" };
        return this.deliver(input, topic, access, active);
      });
    }
    const accepted = await this.change(
      topic.scope,
      (data, revision) => {
        if (!access.canWrite()) return { status: "denied" } as const;
        const existing = data.inputs.find(
          ({ owner, scope, receipt }) =>
            owner === access.owner &&
            scope.mainAgentId === request.mainAgentId &&
            receipt.clientMessageId === request.clientMessageId,
        );
        if (existing) {
          if (existing.fingerprint !== digest) return { status: "conflict" } as const;
          return { status: "existing", input: existing } as const;
        }
        const key = fingerprint([access.owner, topic.scope.mainAgentId, request.clientMessageId]);
        if (data.actions.some(([id]) => id === key)) return { status: "conflict" } as const;
        const grant = this.validGrant(routeRevision, topic, request, access);
        if (!grant) return { status: "target_changed" } as const;
        if (!request.text.trim() && !request.images?.length)
          return { status: "unavailable" } as const;
        const input: InputRecord = {
          scope: topic.scope,
          owner: access.owner,
          fingerprint: digest,
          claimed: false,
          generation: grant.generation,
          implicit: grant.implicit,
          receipt: {
            operationId: randomUUID(),
            clientMessageId: request.clientMessageId,
            delegationId: request.delegationId,
            recipient: grant.route.recipient,
            deliveryState: "queued",
            revision,
            updatedAt: now(),
          },
          input: { text: request.text.trim(), images: request.images },
          intent: request.intent,
        };
        data.inputs.push(input);
        return { status: "new", input } as const;
      },
      (result) => result.status === "new",
    );
    if (!accepted) return { status: "unknown" };
    if (accepted.status !== "new" && accepted.status !== "existing") return accepted;
    const { input } = accepted;
    const receipt = this.visibleInputReceipt(input);
    if (request.intent === "queue") {
      if (!input.claimed && receipt.deliveryState === "queued" && access.canWrite()) {
        this.queueAccess.set(receipt.operationId, access);
        this.waiting.set(request.workspaceId, topic.scope);
        this.wake(request.workspaceId);
      }
      return receipt.deliveryState === "unknown" ||
        (input.claimed && receipt.deliveryState === "queued")
        ? { status: "unknown", receipt }
        : { status: "accepted", receipt };
    }
    if (accepted.status === "existing")
      return receipt.deliveryState === "queued" || receipt.deliveryState === "unknown"
        ? { status: "unknown", receipt }
        : { status: "accepted", receipt };
    return this.steerInput(request, input, topic, access);
  }

  private async steerInput(
    request: Extract<InputRequest, { intent: "steer" }>,
    input: InputRecord,
    topic: Topic,
    access: TopicControlAccess,
  ): Promise<InputResult> {
    const { receipt } = input;
    const active = await this.matchesExpected(topic, request);
    if (!active || active.turn.sessionGeneration !== input.generation) {
      await this.finishInput(input, "stale", { reason: "The target turn changed." });
      return { status: "target_changed" };
    }
    try {
      const steered = await this.deps.manager.steerTopicControlTurn({
        binding: active,
        prompt: request.text,
        operationId: receipt.operationId,
        authorize: access.canWrite,
        admit: () => this.claimInput(input, access),
        accepted: async () => {
          await this.finishInput(input, "delivered", { binding: active });
        },
      });
      if (!steered) {
        await this.finishInput(input, "failed", { reason: "The provider declined steering." });
        return { status: "steer_unavailable" };
      }
      const current = await this.readInput(input);
      return current?.deliveryState === "delivered" || current?.deliveryState === "effective"
        ? { status: "accepted", receipt: current }
        : { status: "unknown", receipt: current };
    } catch (error) {
      if (error instanceof TopicTurnChangedError || error instanceof AgentTurnChangedError) {
        await this.finishInput(input, "stale", { reason: "The target turn changed." });
        return { status: "target_changed" };
      }
      const unknown = await this.finishInput(input, "unknown", { turn: active.turn });
      return { status: "unknown", receipt: unknown };
    }
  }

  private readInput(input: InputRecord) {
    return this.store.run(
      input.scope.workspaceId,
      (data) =>
        data.inputs.find(({ receipt }) => receipt.operationId === input.receipt.operationId)
          ?.receipt,
    );
  }

  private validGrant(
    routeRevision: string,
    topic: Topic,
    request: InputRequest,
    access: TopicControlAccess,
  ) {
    const grant = this.grants.get(routeRevision);
    if (
      !grant ||
      grant.expiresAt <= Date.now() ||
      grant.access.source !== access.source ||
      grant.access.owner !== access.owner ||
      !access.canWrite() ||
      !grant.access.canRead() ||
      !inTopic(grant.route.scope, topic) ||
      grant.route.scope.topicKey !== topic.scope.topicKey ||
      grant.route.delegationId !== request.delegationId ||
      grant.intent !== request.intent
    )
      return;
    if (
      request.intent !== "queue" &&
      (grant.route.turn?.turnId !== request.expectedTurnId ||
        grant.route.turn.sessionGeneration !== request.expectedSessionGeneration)
    )
      return;
    return grant;
  }

  private async matchesExpected(
    topic: Topic,
    request: {
      delegationId: string;
      expectedTurnId: string;
      expectedSessionGeneration: string;
    },
  ): Promise<TurnBinding | undefined> {
    const target = await this.localTarget(topic, request.delegationId);
    const active = target?.active;
    if (
      active?.turn.turnId === request.expectedTurnId &&
      active.turn.sessionGeneration === request.expectedSessionGeneration
    )
      return active;
  }

  private async claimInput(
    input: InputRecord,
    access: TopicControlAccess,
    generation = input.generation,
  ): Promise<void> {
    const claimed = await this.change(input.scope, (data, revision) => {
      const current = data.inputs.find(
        ({ receipt }) => receipt.operationId === input.receipt.operationId,
      );
      if (
        !current ||
        current.claimed ||
        current.receipt.deliveryState !== "queued" ||
        current.owner !== access.owner ||
        !access.canWrite()
      )
        return;
      current.claimed = true;
      current.generation = generation;
      current.receipt.revision = revision;
      current.receipt.updatedAt = now();
      return true;
    });
    if (!claimed) throw new TopicTurnChangedError();
  }

  private finishInput(
    input: InputRecord,
    state: InputRecord["receipt"]["deliveryState"],
    {
      turn,
      reason,
      binding,
    }: { turn?: TopicControlTurn; reason?: string; binding?: TurnBinding } = {},
  ): Promise<InputRecord["receipt"] | undefined> {
    const observedAt = now();
    return this.change(input.scope, (data, revision) => {
      const current = data.inputs.find(
        ({ receipt }) => receipt.operationId === input.receipt.operationId,
      );
      if (!current) return;
      if (
        current.receipt.deliveryState === "queued" ||
        (current.receipt.deliveryState === "delivered" && state === "unknown")
      ) {
        if (state === "delivered" && binding)
          this.markInputDelivered(data, current, binding, revision, observedAt);
        else this.setInput(current, revision, state, turn, reason);
      }
      return current.receipt;
    });
  }

  private wake(workspaceId: string): void {
    if (this.closed || !this.waiting.has(workspaceId) || this.running.has(workspaceId)) return;
    this.running.add(workspaceId);
    void this.drain(workspaceId)
      .catch((err: unknown) =>
        this.deps.logger.warn({ err, workspaceId }, "Could not drain topic inputs"),
      )
      .finally(() => this.running.delete(workspaceId));
  }

  private async drain(workspaceId: string): Promise<void> {
    const inputs = await this.store.run(workspaceId, (data) =>
      data.inputs.filter(
        (input) =>
          input.intent === "queue" &&
          !input.claimed &&
          input.receipt.deliveryState === "queued" &&
          this.queueAccess.has(input.receipt.operationId),
      ),
    );
    if (!inputs.length) {
      this.waiting.delete(workspaceId);
      return;
    }
    const recipients = new Set<string>();
    for (const input of inputs) {
      const { operationId, recipient, delegationId } = input.receipt;
      const access = this.queueAccess.get(operationId);
      if (!access?.canWrite()) {
        this.queueAccess.delete(operationId);
        continue;
      }
      if (recipients.has(recipient.targetAgentId)) continue;
      recipients.add(recipient.targetAgentId);
      const topic = await this.resolveTopic(input.scope);
      if (!topic || !(await this.available(input.scope))) {
        await this.finishInput(input, "stale", { reason: "The topic is no longer available." });
        this.queueAccess.delete(operationId);
        continue;
      }
      const target = await this.queuedTarget(topic, input, access);
      if (!target || (input.implicit && (await this.implicitTarget(topic)) !== delegationId)) {
        await this.finishInput(input, "stale", { reason: "The saved target session changed." });
        this.queueAccess.delete(operationId);
        continue;
      }
      if (
        this.deps.manager.hasInFlightRun(recipient.targetAgentId) ||
        this.deps.manager.getPendingPermissions(recipient.targetAgentId).length
      )
        continue;
      await this.deliver(input, topic, access, undefined, target.generation);
    }
  }

  private async queuedTarget(topic: Topic, input: InputRecord, access: TopicControlAccess) {
    const { delegationId, recipient } = input.receipt;
    const target = this.getTarget(topic, delegationId);
    if (
      !target ||
      target.targetServerId !== this.deps.serverId ||
      target.targetServerId !== recipient.targetServerId ||
      target.targetAgentId !== recipient.targetAgentId
    )
      return;
    if (!this.deps.manager.getTopicSessionGeneration(target.targetAgentId)) {
      const stored = await this.deps.storage.get(target.targetAgentId);
      if (
        !stored ||
        stored.archivedAt ||
        stored.internal ||
        stored.workspaceId !== topic.scope.workspaceId ||
        (target.targetAgentId !== topic.scope.mainAgentId &&
          !isLocalTaskChild(stored.labels, topic.scope.mainAgentId, this.deps.serverId)) ||
        !access.canWrite()
      )
        return;
      await ensureUnarchivedAgentLoaded(target.targetAgentId, {
        agentStorage: this.deps.storage,
        agentManager: this.deps.manager,
        logger: this.deps.logger,
      });
    }
    return this.localTarget(topic, delegationId);
  }

  private async deliver(
    input: InputRecord,
    topic: Topic,
    access: TopicControlAccess,
    expected?: TurnBinding,
    generation = input.generation,
  ): Promise<InputResult> {
    const { operationId, recipient, delegationId } = input.receipt;
    if (!input.input || !generation) return { status: "target_changed" };
    let claimed = false;
    try {
      const iterator = await this.deps.manager.runTopicControlInput({
        target: recipient.targetAgentId,
        generation,
        scope: topic.scope,
        delegationId,
        operationId,
        delegationMessageId: topic.delegations.find(
          (entry) => this.delegationId(topic, entry) === delegationId,
        )?.messageId,
        prompt: buildAgentPrompt(input.input.text, input.input.images),
        expected,
        authorize: () => !this.closed && access.canWrite(),
        admit: async () => {
          if (!(await this.available(topic.scope))) throw new TopicTurnChangedError();
          const currentTopic = await this.resolveTopic(input.scope);
          if (
            !currentTopic ||
            !(await this.localTarget(currentTopic, delegationId)) ||
            (input.implicit && (await this.implicitTarget(currentTopic)) !== delegationId)
          )
            throw new TopicTurnChangedError();
          await this.claimInput(input, access, generation);
          claimed = true;
        },
      });
      void (async () => {
        for await (const _event of iterator) {
          /* AgentManager publishes observations. */
        }
      })()
        .catch(() =>
          this.finishInput(input, "unknown").catch((error: unknown) =>
            this.deps.logger.warn(
              { err: error, operationId },
              "Could not save ambiguous topic handoff",
            ),
          ),
        )
        .finally(async () => {
          await this.store
            .run(
              input.scope.workspaceId,
              (data) =>
                data.inputs.find((item) => item.receipt.operationId === operationId)?.receipt
                  .deliveryState,
            )
            .then((state) => (state === "queued" ? this.finishInput(input, "unknown") : undefined))
            .catch((error: unknown) =>
              this.deps.logger.warn({ err: error, operationId }, "Could not settle topic handoff"),
            );
          this.queueAccess.delete(operationId);
          this.wake(input.scope.workspaceId);
        });
      const receipt = await this.store.run(
        input.scope.workspaceId,
        (data) => data.inputs.find((item) => item.receipt.operationId === operationId)?.receipt,
      );
      return receipt ? { status: "accepted", receipt } : { status: "unknown" };
    } catch (error) {
      if (!claimed && error instanceof AgentTurnBusyError)
        return { status: "accepted", receipt: input.receipt };
      if (!claimed && !access.canWrite()) return { status: "denied" };
      if (!claimed && error instanceof TopicTurnChangedError) return { status: "target_changed" };
      const receipt = await this.finishInput(input, "unknown");
      this.queueAccess.delete(operationId);
      return { status: "unknown", receipt };
    }
  }

  private async action<R extends InputResult | StopResult | WithdrawResult | PermissionResult>(
    topic: Topic,
    access: TopicControlAccess,
    clientMessageId: string,
    digest: string,
    perform: () => Promise<R>,
  ): Promise<R | { status: "conflict" | "unknown" | "denied" }> {
    const key = fingerprint([access.owner, topic.scope.mainAgentId, clientMessageId]);
    const initial = await this.store.run(topic.scope.workspaceId, async (data, write) => {
      if (!access.canWrite()) return { status: "denied" } as const;
      const existing = data.actions.find(([id]) => id === key)?.[1];
      if (existing)
        return existing.fingerprint === digest
          ? (existing.result as R)
          : ({ status: "conflict" } as const);
      if (
        data.inputs.some(
          ({ owner, scope, receipt }) =>
            owner === access.owner &&
            scope.mainAgentId === topic.scope.mainAgentId &&
            receipt.clientMessageId === clientMessageId,
        )
      )
        return { status: "conflict" } as const;
      data.actions.push([key, { fingerprint: digest, result: { status: "unknown" } }]);
      await write();
      return undefined;
    });
    if (initial) {
      if (initial.status === "accepted" && "receipt" in initial && initial.receipt) {
        const operationId = initial.receipt.operationId;
        const input = await this.store.run(topic.scope.workspaceId, (data) =>
          data.inputs.find(
            (item) => item.owner === access.owner && item.receipt.operationId === operationId,
          ),
        );
        if (input) return { ...initial, receipt: this.visibleInputReceipt(input) };
      }
      return initial;
    }
    const result = await perform();
    await this.store.run(topic.scope.workspaceId, async (data, write) => {
      const record = data.actions.find(([id]) => id === key)?.[1];
      if (!record) return;
      record.result = result;
      await write();
    });
    return access.canWrite() ? result : { status: "denied" };
  }

  private async stop(
    request: Request<"workspace.topic.control.stop.request">,
    access: TopicControlAccess,
  ): Promise<StopResult> {
    const topic = await this.resolveTopic(request);
    if (!topic) return { status: "stale" };
    const digest = this.actionDigest(topic, request);
    return this.action<StopResult>(topic, access, request.clientMessageId, digest, async () => {
      const binding = await this.matchesExpected(topic, request);
      if (!binding) return { status: "stale" };
      const startRevision = await this.revision(request.workspaceId);
      const receipt: StopReceipt = {
        status: "accepted",
        operationId: randomUUID(),
        clientMessageId: request.clientMessageId,
        delegationId: request.delegationId,
        turn: binding.turn,
        revision: startRevision,
        updatedAt: now(),
      };
      try {
        const outcome = await this.deps.manager.stopTopicControlTurn(binding, access.canWrite);
        if (outcome.status !== "settled") return { status: "unknown", receipt };
        return (
          (await this.change(topic.scope, (data, revision) => {
            const observed = data.turns.find((turn) => sameBinding(binding, turn));
            if (observed?.state !== "stopped") return;
            const evidence = this.addEvidence(
              data,
              binding,
              revision,
              binding.sourceMessageId,
              "The selected turn was canceled.",
              "summary",
            );
            return { ...receipt, status: "stopped" as const, revision, evidence: evidence.ref };
          })) ?? { status: "unknown", receipt }
        );
      } catch (error) {
        return error instanceof TopicTurnChangedError
          ? { status: "stale" }
          : { status: "unknown", receipt };
      }
    });
  }

  private actionDigest(
    topic: Topic,
    request: WorkspaceTopicControlRequest & TopicControlScope,
  ): string {
    const {
      requestId: _requestId,
      topicKey: _topicKey,
      taskId: _taskId,
      rootMessageId: _root,
      ...fields
    } = request;
    return fingerprint([topic.scope.rootMessageId, fields]);
  }

  private async withdraw(
    request: Request<"workspace.topic.control.withdraw.request">,
    access: TopicControlAccess,
  ): Promise<WithdrawResult> {
    const topic = await this.resolveTopic(request);
    if (!topic) return { status: "stale" };
    return this.action<WithdrawResult>(
      topic,
      access,
      request.clientMessageId,
      this.actionDigest(topic, request),
      async () => {
        const result = await this.change<WithdrawResult>(
          topic.scope,
          (data, revision) => {
            if (!access.canWrite()) return { status: "denied" };
            const input = data.inputs.find(
              ({ owner, scope, receipt }) =>
                owner === access.owner &&
                inTopic(scope, topic) &&
                receipt.operationId === request.queuedOperationId &&
                receipt.delegationId === request.delegationId,
            );
            if (!input) return { status: "stale" };
            const { receipt } = input;
            if (receipt.deliveryState === "withdrawn")
              return { status: "already_withdrawn", receipt };
            if (receipt.deliveryState === "unknown") return { status: "unknown", receipt };
            if (receipt.deliveryState !== "queued" || input.claimed)
              return { status: "too_late", receipt };
            if (receipt.revision !== request.expectedRevision) return { status: "stale" };
            this.setInput(input, revision, "withdrawn");
            return { status: "withdrawn", receipt: input.receipt };
          },
          (outcome) => outcome.status === "withdrawn",
        );
        if (result?.status === "withdrawn") this.queueAccess.delete(request.queuedOperationId);
        return result ?? { status: "unknown" };
      },
    );
  }

  private async permission(
    request: Request<"workspace.topic.control.permission.respond.request">,
    access: TopicControlAccess,
  ): Promise<PermissionResult> {
    const topic = await this.resolveTopic(request);
    if (!topic) return { status: "stale" };
    return this.action<PermissionResult>(
      topic,
      access,
      request.clientMessageId,
      this.actionDigest(topic, request),
      async () => {
        const read = () =>
          this.store.run(request.workspaceId, (data) =>
            data.permissions.find(
              (record) =>
                record.sourceRequestId === request.sourceRequestId &&
                targetMatches(record.binding, topic, request.delegationId) &&
                sameTurn(record.binding.turn, request),
            ),
          );
        const record = await read();
        if (!record) return { status: "unknown" };
        if (record.state !== "pending") return permissionResult(record);
        const active = await this.localTarget(topic, request.delegationId);
        const binding = active?.active;
        if (
          record.revision !== request.expectedRevision ||
          !binding ||
          !sameBinding(record.binding, binding)
        )
          return { status: "stale" };
        if (!access.canWrite()) return { status: "denied" };
        const current = this.deps.manager
          .getPendingPermissions(request.targetAgentId)
          .find(({ id }) => id === request.sourceRequestId);
        if (!current) return { status: "stale" };
        const response = makePermissionResponse(current, request.actionId, request.answers);
        if (!response) return { status: "denied" };
        try {
          await this.deps.manager.respondToPermission(
            request.targetAgentId,
            request.sourceRequestId,
            response,
            { binding, authorize: access.canWrite, owner: access.owner, request: current },
          );
          const resolved = await read();
          const outcome = resolved && permissionResult(resolved);
          return outcome?.status === "already_resolved"
            ? { ...outcome, status: "applied" }
            : { status: "unknown" };
        } catch (error) {
          const after = await read();
          if (after && after.state !== "pending") return permissionResult(after);
          if (error instanceof PermissionResponseAdmissionError)
            return { status: error.code === "permission_response_expired" ? "stale" : "denied" };
          return { status: "unknown" };
        }
      },
    );
  }

  async refreshWorkspace(workspaceId: string): Promise<void> {
    const scopeIds = await this.store.run(
      workspaceId,
      (data) => new Set(data.turns.map(({ scope }) => scope.mainAgentId)),
    );
    for (const mainAgentId of scopeIds) {
      const scope = { workspaceId, mainAgentId };
      if (await this.available(scope)) await this.refresh(scope);
    }
  }

  async refresh(scope: WorkspaceScope): Promise<void> {
    for (const topic of await this.topics(scope)) {
      await this.change(topic.scope, () => true);
    }
  }

  async listFinishedDelegationReports(scope: WorkspaceScope, agentId?: string) {
    return this.store.run(scope.workspaceId, (data) => {
      const reports = [];
      for (const binding of data.turns) {
        if (
          binding.state !== "completed" ||
          !binding.finishedAttentionTimestamp ||
          !binding.delegationMessageId ||
          binding.scope.mainAgentId !== scope.mainAgentId ||
          binding.turn.targetServerId !== this.deps.serverId ||
          binding.turn.targetAgentId === scope.mainAgentId ||
          (agentId !== undefined && binding.turn.targetAgentId !== agentId)
        )
          continue;
        const latest = data.evidence.findLast(
          (item) => item.reportState !== undefined && sameBinding(item.binding, binding),
        );
        if (latest?.reportState !== "received") continue;
        reports.push({
          binding,
          attentionTimestamp: binding.finishedAttentionTimestamp,
          sourceMessageId: latest.sourceMessageId,
        });
      }
      return reports;
    });
  }

  async recordReport(input: {
    scope: WorkspaceScope;
    delegationId: string;
    turnId: string;
    targetAgentId: string;
    sourceMessageId: string;
    text: string;
    status: "completed" | "blocked";
    observedAt?: string;
    topicEvidence?: ReportTopicEvidence;
    rootMessageId?: string;
    taskId?: string;
  }): Promise<void> {
    const observedAt = input.observedAt ?? now();
    const matchesReportTurn = (turn: ObservedTurn) =>
      turn.scope.mainAgentId === input.scope.mainAgentId &&
      turn.delegationId === input.delegationId &&
      turn.turn.turnId === input.turnId &&
      turn.turn.targetAgentId === input.targetAgentId &&
      (!input.topicEvidence ||
        (turn.turn.targetServerId === this.deps.serverId &&
          turn.turn.sessionGeneration === input.topicEvidence.sessionGeneration &&
          turn.delegationMessageId === input.topicEvidence.delegationMessageId &&
          turn.scope.rootMessageId === input.rootMessageId &&
          turn.scope.taskId === input.taskId));
    const matches = await this.store.run(input.scope.workspaceId, (data) =>
      data.turns.filter(matchesReportTurn),
    );
    if (matches.length !== 1) return;
    const binding = matches[0]!;
    const changed = await this.change(binding.scope, async (data, revision) => {
      // Recheck after acquiring the write slot in case a session reused the provider's turn ID.
      const candidates = data.turns.filter(matchesReportTurn);
      const turn = candidates[0];
      if (candidates.length !== 1 || !turn || !sameBinding(turn, binding)) return;
      if (
        data.evidence.some(
          (item) =>
            item.sourceMessageId === input.sourceMessageId && sameBinding(item.binding, binding),
        )
      )
        return;
      const evidence = this.addEvidence(
        data,
        binding,
        revision,
        input.sourceMessageId,
        input.text.trim(),
        "summary",
      );
      if (input.topicEvidence) {
        evidence.artifacts = await Promise.all(
          input.topicEvidence.artifacts.map(async (artifact, position) => {
            const digest = reportArtifactDigest(artifact);
            const evidenceRef = {
              ...binding.turn,
              evidenceId: fingerprint([
                "topic-report-artifact",
                evidence.ref.evidenceId,
                position,
                digest,
              ]),
              evidenceRevision: revision,
            };
            await this.store.writeReportArtifact(evidenceRef, artifact);
            return { kind: artifact.kind, label: artifact.label, evidenceRef, digest };
          }),
        );
      }
      evidence.reportState = "empty";
      if (input.status === "blocked") evidence.reportState = "blocked";
      else if (evidence.text) evidence.reportState = "received";
      const current = turn.conclusion;
      const replacesBlocked =
        current?.resultKind === "report_summary" &&
        evidence.reportState === "received" &&
        data.evidence.some(
          (item) =>
            item.reportState === "blocked" &&
            item.ref.evidenceId === current.evidenceRef.evidenceId &&
            item.ref.evidenceRevision === current.evidenceRef.evidenceRevision &&
            sameBinding(item.binding, binding),
        );
      if (evidence.text && (!current || current.resultKind === "missing" || replacesBlocked))
        turn.conclusion = {
          resultKind: "report_summary",
          delegationId: binding.delegationId,
          turn: binding.turn,
          evidenceRef: evidence.ref,
          preview: evidence.text,
          verificationGaps: this.evidenceVerificationGaps(evidence),
        };
      const reportPhase = {
        received: "report_received",
        blocked: "report_blocked",
        empty: "report_empty",
      } as const;
      this.recordMilestone(data, binding, {
        phase: reportPhase[evidence.reportState],
        sourceId: input.sourceMessageId,
        revision,
        observedAt,
        ref: evidence.text ? evidence.ref : undefined,
      });
      return true;
    });
    if (changed) this.scheduleAcceptanceReconciliation(binding.scope.workspaceId);
  }

  async handle(
    request: Exclude<
      WorkspaceTopicControlRequest,
      { type: "workspace.topic.control.subscription.set.request" }
    >,
    access: TopicControlAccess,
  ): Promise<WorkspaceTopicControlOutbound> {
    const { requestId } = request;
    const allowed = access.canRead() && (await this.available(request));
    const denied = !allowed || !access.canRead();
    const denyWrite = denied || !access.canWrite();
    switch (request.type) {
      case "workspace.topic.control.list.request":
        return {
          type: "workspace.topic.control.list.response",
          payload: {
            requestId,
            result: denied ? { status: "denied" } : await this.list(request, access),
          },
        };
      case "workspace.topic.control.target.resolve.request":
        return {
          type: "workspace.topic.control.target.resolve.response",
          payload: {
            requestId,
            result: denied ? { status: "denied" } : await this.route(request, access),
          },
        };
      case "workspace.topic.control.evidence.get.request":
        return {
          type: "workspace.topic.control.evidence.get.response",
          payload: {
            requestId,
            result: denied ? { status: "denied" } : await this.evidence(request, access),
          },
        };
      case "workspace.topic.control.input.request":
        return {
          type: "workspace.topic.control.input.response",
          payload: {
            requestId,
            result: denyWrite ? { status: "denied" } : await this.input(request, access),
          },
        };
      case "workspace.topic.control.stop.request":
        return {
          type: "workspace.topic.control.stop.response",
          payload: {
            requestId,
            result: denyWrite ? { status: "denied" } : await this.stop(request, access),
          },
        };
      case "workspace.topic.control.withdraw.request":
        return {
          type: "workspace.topic.control.withdraw.response",
          payload: {
            requestId,
            result: denyWrite ? { status: "denied" } : await this.withdraw(request, access),
          },
        };
      case "workspace.topic.control.permission.respond.request":
        return {
          type: "workspace.topic.control.permission.respond.response",
          payload: {
            requestId,
            result: denyWrite ? { status: "denied" } : await this.permission(request, access),
          },
        };
    }
  }
}

export function isTopicControlRequest(request: {
  type: string;
}): request is WorkspaceTopicControlRequest {
  switch (request.type) {
    case "workspace.topic.control.list.request":
    case "workspace.topic.control.target.resolve.request":
    case "workspace.topic.control.evidence.get.request":
    case "workspace.topic.control.input.request":
    case "workspace.topic.control.stop.request":
    case "workspace.topic.control.withdraw.request":
    case "workspace.topic.control.permission.respond.request":
    case "workspace.topic.control.subscription.set.request":
      return true;
    default:
      return false;
  }
}

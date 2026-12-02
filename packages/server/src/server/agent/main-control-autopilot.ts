import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentReportBlockerCategory } from "@getpaseo/protocol/agent-message";
import {
  type MainControlAutopilotAction,
  type MainControlAutopilotScope,
  type MainControlAutopilotState,
  MainControlAutopilotScopeSchema,
  MainControlAutopilotPauseReasonSchema,
} from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writeJsonFileAtomic } from "../atomic-file.js";

type AutopilotSettingAction = Exclude<MainControlAutopilotAction, "prepare">;

const overrideSchema = MainControlAutopilotScopeSchema.extend({
  status: z.enum(["off", "active", "paused"]),
  pauseReason: MainControlAutopilotPauseReasonSchema.optional(),
});
const gateSchema = MainControlAutopilotScopeSchema.extend({ id: z.string().min(1) });
const stopTargetSchema = z.object({
  agentId: z.string().min(1),
  provider: z.string().min(1),
  providerSessionId: z.string().min(1),
  turnId: z.string().min(1),
});
export type AutopilotStopTarget = z.infer<typeof stopTargetSchema>;
const stopSchema = MainControlAutopilotScopeSchema.extend({
  generation: z.number().int().positive(),
  // COMPAT(autopilot-stop-provider): added in v0.18.0, remove after 2027-05-28.
  // An unidentified legacy target stays pending and cannot match a real provider.
  targets: z.array(stopTargetSchema.extend({ provider: z.string().default("") })).optional(),
});
const reportWakeSchema = MainControlAutopilotScopeSchema.extend({
  generation: z.number().int().nonnegative(),
  inheritsWorkspace: z.boolean(),
  expired: z.literal(true).optional(),
  fingerprint: z.string().optional(),
});
const MAX_PENDING_REPORT_WAKES = 4096;
const REVISION_BLOCK_SIZE = 2 ** 32;
const persistedSchema = z.object({
  overrides: z.array(overrideSchema),
  gates: z.array(gateSchema),
  pendingStops: z.array(stopSchema),
  generations: z.record(z.string(), z.number().int().nonnegative()).optional(),
  reportWakes: z.record(z.string(), reportWakeSchema).optional(),
  revisionCeiling: z.number().int().nonnegative().optional(),
});
type Override = z.infer<typeof overrideSchema>;
type Gate = z.infer<typeof gateSchema>;
interface GateFence {
  generation: number;
  keys: string[];
}
type PendingStop = z.infer<typeof stopSchema>;
type ReportWake = z.infer<typeof reportWakeSchema>;
type StoredState = z.infer<typeof persistedSchema>;
export function autopilotGateId(kind: "permission" | "blocker" | "durable", ...identity: string[]) {
  return JSON.stringify([kind, ...identity]);
}

function scopeKey(scope: MainControlAutopilotScope) {
  return JSON.stringify([scope.workspaceId, scope.topicKey]);
}

function workspaceGateKey(workspaceId: string) {
  return JSON.stringify([workspaceId, null, "gate"]);
}

function samePendingStop(a: PendingStop, b: PendingStop) {
  return scopeKey(a) === scopeKey(b) && a.generation === b.generation;
}

function nextOverride(
  scope: MainControlAutopilotScope,
  action: AutopilotSettingAction,
): Override | undefined {
  switch (action) {
    case "inherit":
      return undefined;
    case "disable":
      return scope.topicKey ? { ...scope, status: "off" } : undefined;
    case "pause":
      return { ...scope, status: "paused", pauseReason: "manual_pause" };
    case "enable":
    case "resume":
      return { ...scope, status: "active" };
  }
}

export class MainControlAutopilot {
  private snapshot: StoredState = { overrides: [], gates: [], pendingStops: [] };
  private readonly taskBindings = new Map<string, Map<string, string>>();
  private pending = Promise.resolve();
  private readonly startingStops = new Map<string, number>();
  private readonly addingGates = new Map<string, Gate>();
  private readonly provisionalGateFences = new Map<string, GateFence>();
  private readonly gateWrites = new Map<string, Promise<void>>();
  private restoredStops: readonly PendingStop[] = [];
  private readonly restoredPermissionGates = new Map<string, Gate>();
  private epoch = 0;
  private readonly fenced = new Map<string, number>();
  private readonly manualPauses = new Map<string, number>();
  private revisionBase = 0;
  private revision = 0;
  private revisionCeiling = REVISION_BLOCK_SIZE - 1;
  private readonly revisions = new Map<string, number>();
  private readonly observers = new Set<(state: MainControlAutopilotState) => void>();
  private readonly file: string;

  constructor(paseoHome: string) {
    this.file = join(paseoHome, "main-control-autopilot.json");
  }

  async load(): Promise<void> {
    const data = await readFile(this.file, "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "[]";
      throw error;
    });
    const input: unknown = JSON.parse(data);
    // COMPAT(autopilot-array): added in v0.18.0, remove after 2027-05-28.
    const snapshot: StoredState = Array.isArray(input)
      ? { overrides: z.array(overrideSchema).parse(input), gates: [], pendingStops: [] }
      : persistedSchema.parse(input);
    // Reserve the whole range before serving any state. In-memory changes such as
    // topic bindings and in-flight stops must not reuse a revision after a restart.
    this.revisionBase = (snapshot.revisionCeiling ?? -1) + 1;
    this.revision = this.revisionBase;
    this.revisionCeiling = this.revisionBase + REVISION_BLOCK_SIZE - 1;
    if (!Number.isSafeInteger(this.revisionCeiling))
      throw new Error("Automatic advancement revision range exhausted.");
    await writeJsonFileAtomic(this.file, { ...snapshot, revisionCeiling: this.revisionCeiling });
    this.snapshot = snapshot;
    this.revisions.clear();
    for (const [key, generation] of Object.entries(this.snapshot.generations ?? {})) {
      this.fenced.set(key, generation);
      this.epoch = Math.max(this.epoch, generation);
    }
    this.restoredStops = this.snapshot.pendingStops;
    this.restoredPermissionGates.clear();
    for (const gate of this.snapshot.gates) {
      if (gate.id.startsWith('["permission",')) this.restoredPermissionGates.set(gate.id, gate);
      const key = workspaceGateKey(gate.workspaceId);
      if (!gate.topicKey && !this.fenced.has(key)) this.fenced.set(key, ++this.epoch);
    }
  }

  get(scope: MainControlAutopilotScope): MainControlAutopilotState & { revision: number } {
    scope = this.canonicalScope(scope);
    const base = this.setting(scope);
    const gate = this.hasGate(scope);
    const pending = this.hasPendingStop(scope);
    return {
      ...base,
      revision: this.currentRevision(scope),
      ...(pending ? { status: "paused", pausePending: true, pauseReason: "manual_pause" } : {}),
      ...(gate ? { status: "paused", pauseReason: "redline_gate" } : {}),
    };
  }

  setting(scope: MainControlAutopilotScope, state = this.snapshot): MainControlAutopilotState {
    const explicit = this.explicitOverride(scope, state);
    const workspace = this.explicitOverride({ workspaceId: scope.workspaceId }, state);
    return {
      ...this.canonicalScope(scope),
      status: explicit?.status ?? workspace?.status ?? "off",
      pauseReason: (explicit ?? workspace)?.pauseReason,
      ...(!explicit && scope.topicKey ? { inherited: true } : {}),
    };
  }

  bindTopics(
    workspaceId: string,
    tasks: readonly { taskId: string; rootMessageId?: string }[],
    publishStopKeys = false,
  ): void {
    const bindings = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const { taskId, rootMessageId } of tasks) {
      if (!rootMessageId) continue;
      const root = "msg:" + rootMessageId;
      if (bindings.has(root)) ambiguous.add(root);
      bindings.set(root, "task:" + taskId);
    }
    for (const root of ambiguous) bindings.delete(root);
    const previous = this.taskBindings.get(workspaceId);
    const changed = new Set<string>();
    for (const root of new Set([...(previous?.keys() ?? []), ...bindings.keys()])) {
      const oldTask = previous?.get(root);
      const newTask = bindings.get(root);
      if (oldTask === newTask) continue;
      changed.add(root);
      if (oldTask) changed.add(oldTask);
      if (newTask) changed.add(newTask);
    }
    if (!changed.size) return;
    const before = publishStopKeys ? this.topicStopKeys(workspaceId).join("\0") : undefined;
    this.taskBindings.set(workspaceId, bindings);
    const scopes = [...changed].map((topicKey) => ({ workspaceId, topicKey }));
    this.advanceRevision(scopes.map(scopeKey));
    for (const topicKey of new Set(scopes.map((scope) => this.canonicalScope(scope).topicKey)))
      this.publish({ workspaceId, topicKey });
    if (before !== undefined && before !== this.topicStopKeys(workspaceId).join("\0"))
      this.publish({ workspaceId });
  }

  canonicalScope(scope: MainControlAutopilotScope): MainControlAutopilotScope {
    const { workspaceId, topicKey } = scope;
    const taskKey = topicKey && this.taskBindings.get(workspaceId)?.get(topicKey);
    return taskKey ? { workspaceId, topicKey: taskKey } : scope;
  }

  topicStopKeys(workspaceId: string): string[] {
    const overrides = new Map<string, Override>();
    for (const entry of this.snapshot.overrides) {
      if (entry.workspaceId !== workspaceId || !entry.topicKey) continue;
      const scope = this.canonicalScope(entry);
      if (scope.topicKey && (scope.topicKey === entry.topicKey || !overrides.has(scope.topicKey)))
        overrides.set(scope.topicKey, entry);
    }
    const keys = new Set<string>();
    for (const [key, entry] of overrides) if (entry.status === "active") keys.add(key);
    for (const entry of this.snapshot.pendingStops) {
      if (entry.workspaceId !== workspaceId) continue;
      const { topicKey } = this.canonicalScope(entry);
      if (topicKey) keys.add(topicKey);
    }
    return [...keys].sort();
  }

  hasPersistedTopicStop(scope: MainControlAutopilotScope): boolean {
    if (!scope.topicKey || !MainControlAutopilotScopeSchema.safeParse(scope).success) return false;
    return (
      this.explicitOverride(scope)?.status === "active" ||
      this.snapshot.pendingStops.some((stop) => stop.topicKey && this.sameScope(stop, scope))
    );
  }

  private keys(scope: MainControlAutopilotScope): string[] {
    const canonical = this.canonicalScope(scope);
    const keys = [scopeKey(canonical)];
    if (!canonical.topicKey?.startsWith("task:")) return keys;
    for (const [root, task] of this.taskBindings.get(scope.workspaceId) ?? []) {
      if (task === canonical.topicKey)
        keys.push(scopeKey({ workspaceId: scope.workspaceId, topicKey: root }));
    }
    return keys;
  }

  private sameScope(a: MainControlAutopilotScope, b: MainControlAutopilotScope): boolean {
    return scopeKey(this.canonicalScope(a)) === scopeKey(this.canonicalScope(b));
  }

  private explicitOverride(
    scope: MainControlAutopilotScope,
    { overrides }: Pick<StoredState, "overrides"> = this.snapshot,
  ) {
    for (const key of this.keys(scope)) {
      const override = overrides.find((entry) => scopeKey(entry) === key);
      if (override) return override;
    }
    return undefined;
  }

  private affectedKeys(scope: MainControlAutopilotScope, state = this.snapshot) {
    const keys = this.keys(scope);
    if (scope.topicKey && !this.explicitOverride(scope, state))
      keys.push(scopeKey({ workspaceId: scope.workspaceId }));
    return keys;
  }

  private currentRevision(scope: MainControlAutopilotScope): number {
    return Math.max(
      this.revisionBase,
      this.revisions.get(workspaceGateKey(scope.workspaceId)) ?? 0,
      ...this.affectedKeys(scope).map((key) => this.revisions.get(key) ?? 0),
    );
  }

  assertRevision(scope: MainControlAutopilotScope, expectedRevision?: number): void {
    if (expectedRevision !== undefined && this.currentRevision(scope) !== expectedRevision)
      throw new Error("Automatic advancement changed. Refresh its status and try again.");
  }

  private advanceRevision(keys: string[]): void {
    if (this.revision === this.revisionCeiling)
      throw new Error("Automatic advancement revision range exhausted.");
    ++this.revision;
    for (const key of keys) this.revisions.set(key, this.revision);
  }

  private advanceScopeRevision(scope: MainControlAutopilotScope, workspaceGate = false): void {
    const keys = this.keys(scope);
    if (workspaceGate && !scope.topicKey) keys.push(workspaceGateKey(scope.workspaceId));
    this.advanceRevision(keys);
  }

  private hasGate(scope: MainControlAutopilotScope) {
    const matches = (entry: Gate) => this.gateApplies(entry, scope);
    return this.snapshot.gates.some(matches) || [...this.addingGates.values()].some(matches);
  }

  private gateApplies(gate: Gate, scope: MainControlAutopilotScope) {
    return (
      gate.workspaceId === scope.workspaceId && (!gate.topicKey || this.sameScope(gate, scope))
    );
  }

  private hasPendingStop(scope: MainControlAutopilotScope) {
    const keys = this.affectedKeys(scope);
    return (
      keys.some((key) => this.startingStops.has(key)) ||
      this.snapshot.pendingStops.some((entry) =>
        keys.includes(scopeKey(this.canonicalScope(entry))),
      )
    );
  }

  private fence(scope: MainControlAutopilotScope) {
    const epoch = ++this.epoch;
    for (const key of this.keys(scope)) this.fenced.set(key, epoch);
    return epoch;
  }

  generation(scope: MainControlAutopilotScope) {
    const keys = [...this.affectedKeys(scope), workspaceGateKey(scope.workspaceId)];
    return Math.max(
      ...keys.map((key) => this.fenced.get(key) ?? 0),
      ...Array.from(this.provisionalGateFences.values(), (fence) =>
        fence.keys.some((key) => keys.includes(key)) ? fence.generation : 0,
      ),
    );
  }

  activeLease(scope: MainControlAutopilotScope): (() => boolean) | undefined {
    const generation = this.generation(scope);
    const active = () =>
      this.get(scope).status === "active" && this.generation(scope) === generation;
    return active() ? active : undefined;
  }

  mayWake(scope: MainControlAutopilotScope): boolean {
    return this.get(scope).status !== "paused";
  }

  captureReportWake(): (scope: MainControlAutopilotScope) => ReportWake {
    const generation = this.epoch;
    const settings = { overrides: this.snapshot.overrides };
    return (scope) => ({
      ...scope,
      generation,
      inheritsWorkspace: !this.explicitOverride(scope, settings),
    });
  }

  private reportWakeExpired(wake: ReportWake): boolean {
    if (wake.expired) return true;
    const keys = this.affectedKeys(wake);
    if (wake.inheritsWorkspace) keys.push(scopeKey({ workspaceId: wake.workspaceId }));
    return keys.some((key) => (this.manualPauses.get(key) ?? 0) > wake.generation);
  }

  admitReportWake(
    id: string,
    observation: ReportWake,
    fingerprint?: string,
  ): Promise<() => boolean> {
    return this.serialize(async () => {
      const existing = this.snapshot.reportWakes?.[id];
      if (existing) return this.watchReportWake(id, existing);
      const reportWakes = this.snapshot.reportWakes ?? {};
      // An unacknowledged report can still replay. Refuse new admissions at the cap
      // instead of evicting an older identity and letting it acquire a fresh wake.
      if (Object.keys(reportWakes).length >= MAX_PENDING_REPORT_WAKES)
        throw new Error("Too many unacknowledged automatic reports.");
      const wake = this.reportWakeExpired(observation)
        ? { ...observation, fingerprint, expired: true as const }
        : { ...observation, fingerprint };
      await this.persist({ ...this.snapshot, reportWakes: { ...reportWakes, [id]: wake } });
      return this.watchReportWake(id, wake);
    });
  }

  private watchReportWake(id: string, wake: ReportWake) {
    let expired = false;
    return () => {
      expired ||= this.reportWakeExpired(this.snapshot.reportWakes?.[id] ?? wake);
      return expired;
    };
  }

  completeReportWake(id: string, rejectedFingerprint?: string): Promise<void> {
    return this.serialize(async () => {
      const wake = this.snapshot.reportWakes?.[id];
      // A rejected push for the same ID can carry a different body from an earlier attempt.
      if (!wake || (rejectedFingerprint !== undefined && wake.fingerprint !== rejectedFingerprint))
        return;
      const reportWakes = { ...this.snapshot.reportWakes };
      delete reportWakes[id];
      await this.persist({ ...this.snapshot, reportWakes });
    });
  }

  private retireReportWakes() {
    return Object.fromEntries(
      Object.entries(this.snapshot.reportWakes ?? {}).map(([id, wake]) => [
        id,
        this.reportWakeExpired(wake) ? { ...wake, expired: true as const } : wake,
      ]),
    );
  }

  stopPredatesRuntime(scope: MainControlAutopilotScope): boolean {
    return this.getRestoredStops().some((entry) => this.sameScope(entry, scope));
  }

  getRestoredStops(scope?: MainControlAutopilotScope): readonly PendingStop[] {
    const keys = scope && this.affectedKeys(scope);
    return this.restoredStops.filter(
      (stop) =>
        (!keys || keys.includes(scopeKey(this.canonicalScope(stop)))) &&
        this.snapshot.pendingStops.some((pending) => samePendingStop(pending, stop)),
    );
  }

  confirmRestoredStop(stop: PendingStop): Promise<void> {
    return this.serialize(async () => {
      if (!this.restoredStops.some((entry) => samePendingStop(entry, stop))) return;
      await this.clearPendingStop(stop);
    });
  }

  private async clearPendingStop(stop: PendingStop): Promise<void> {
    const { pendingStops } = this.snapshot;
    const current = pendingStops.find((entry) => samePendingStop(entry, stop));
    if (!current || current.targets?.some(({ provider }) => !provider)) return;
    const remaining = pendingStops.filter((entry) => !samePendingStop(entry, stop));
    const scope = { workspaceId: stop.workspaceId, topicKey: stop.topicKey };
    await this.persist({ ...this.snapshot, pendingStops: remaining }, undefined, () =>
      this.advanceScopeRevision(scope),
    );
    this.publish(scope);
  }

  getRestoredPermissionGates(scope?: MainControlAutopilotScope): readonly Gate[] {
    return [...this.restoredPermissionGates.values()].filter(
      (gate) => !scope || this.gateApplies(gate, scope),
    );
  }

  observe(onChange: (state: MainControlAutopilotState) => void): () => void {
    this.observers.add(onChange);
    return () => this.observers.delete(onChange);
  }

  private publish(scope: MainControlAutopilotScope) {
    const state = this.get(scope);
    for (const observer of this.observers) observer(state);
    return state;
  }

  private publishGateChange(scope: MainControlAutopilotScope) {
    this.publish(scope);
    if (scope.topicKey) return;
    // Inherited topics refresh on the workspace event. Explicit topics need
    // their own state because their settings do not inherit workspace changes.
    const topics = new Set(
      this.snapshot.overrides
        .filter((entry) => entry.workspaceId === scope.workspaceId && entry.topicKey)
        .map((entry) => this.canonicalScope(entry).topicKey),
    );
    for (const topicKey of topics) this.publish({ workspaceId: scope.workspaceId, topicKey });
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work);
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async persist(
    next: StoredState,
    assertCurrent?: () => void,
    onCommit?: () => void,
    generations = this.fenced,
  ) {
    await writeJsonFileAtomic(
      this.file,
      {
        ...next,
        generations: Object.fromEntries(generations),
        revisionCeiling: this.revisionCeiling,
      },
      undefined,
      assertCurrent,
    );
    this.snapshot = next;
    onCommit?.();
  }

  private overridesWith(scope: MainControlAutopilotScope, override?: Override) {
    const remaining = this.snapshot.overrides.filter((entry) => !this.sameScope(scope, entry));
    if (override) remaining.push(override);
    return remaining;
  }

  async update(
    scope: MainControlAutopilotScope,
    action: AutopilotSettingAction,
    assertCurrent?: () => void,
    stop?: () => Promise<boolean>,
    captureStopTargets?: () => readonly AutopilotStopTarget[] | undefined,
    assertInheritedActive?: () => void,
    expectedRevision?: number,
  ): Promise<MainControlAutopilotState> {
    assertCurrent?.();
    const braking = action === "pause" || action === "disable" || action === "inherit";
    const beginBrake = () => {
      const mark = scopeKey(this.canonicalScope(scope));
      const epoch = this.fence(scope);
      if (action === "pause") {
        for (const key of this.keys(scope)) this.manualPauses.set(key, epoch);
      }
      this.startingStops.set(mark, (this.startingStops.get(mark) ?? 0) + 1);
      this.advanceScopeRevision(scope);
      return () => {
        const remaining = (this.startingStops.get(mark) ?? 1) - 1;
        if (remaining) this.startingStops.set(mark, remaining);
        else this.startingStops.delete(mark);
        this.advanceRevision([mark, ...this.keys(scope)]);
      };
    };
    // Existing callers brake immediately. A revision-bearing update must first
    // wait for preceding writes, then compare and claim the pause together.
    let release = braking && expectedRevision === undefined ? beginBrake() : undefined;
    const pendingStop = await this.serialize(async () => {
      try {
        assertCurrent?.();
        this.assertRevision(scope, expectedRevision);
        if (braking && !release) release = beginBrake();
        return await this.applyUpdate(
          scope,
          action,
          assertCurrent,
          !!stop,
          captureStopTargets,
          assertInheritedActive,
        );
      } finally {
        release?.();
      }
    });
    this.publish(scope);
    if (pendingStop && stop && (await stop()))
      await this.serialize(() => this.clearPendingStop(pendingStop));
    return this.get(scope);
  }

  private async applyUpdate(
    scope: MainControlAutopilotScope,
    action: AutopilotSettingAction,
    assertCurrent: (() => void) | undefined,
    canStop: boolean,
    captureStopTargets?: () => readonly AutopilotStopTarget[] | undefined,
    assertInheritedActive?: () => void,
  ): Promise<PendingStop | undefined> {
    if (action === "inherit" && !scope.topicKey)
      throw new Error("Only a topic can inherit automatic advancement.");
    if (action !== "pause") {
      if (this.hasGate(scope))
        throw new Error("Resolve the pending authorization before changing automatic advancement.");
      const keys = this.affectedKeys(scope);
      if (
        this.snapshot.pendingStops.some((entry) =>
          keys.includes(scopeKey(this.canonicalScope(entry))),
        )
      )
        throw new Error("Retry the pause until the provider confirms it stopped.");
    }
    const target = this.canonicalScope(scope);
    const before = this.setting(scope).status;
    const overrides = this.overridesWith(target, nextOverride(target, action));
    const next = { ...this.snapshot, overrides };
    const after = this.setting(scope, next).status;
    const validate = () => {
      assertCurrent?.();
      if (action === "inherit" && after === "active") assertInheritedActive?.();
    };
    validate();
    if (action === "pause" && this.snapshot.reportWakes) {
      // Save the pause and its effect on queued reports together. No history of
      // pause generations is needed on disk once their report receipts settle.
      next.reportWakes = this.retireReportWakes();
    }
    const needsStop =
      canStop && (action === "pause" || (before === "active" && after !== "active"));
    const generation = this.fence(scope);
    let pendingStop: PendingStop | undefined;
    if (needsStop) {
      // A retry must let its stop callback reconcile the original provider
      // turn. It cannot replace the evidence with the current runtime's turns.
      pendingStop = this.snapshot.pendingStops.find((entry) => this.sameScope(entry, target));
      if (!pendingStop) {
        const targets = z.array(stopTargetSchema).optional().parse(captureStopTargets?.());
        pendingStop = { ...target, generation, targets };
        next.pendingStops = [...next.pendingStops, pendingStop];
      }
    }
    await this.persist(next, validate, () => this.advanceScopeRevision(target));
    return pendingStop;
  }

  pauseIfActive(scope: MainControlAutopilotScope, reason: "autopilot_budget_exhausted") {
    const active = this.activeLease(scope);
    if (!active) return Promise.resolve(this.get(scope));
    return this.serialize(async () => {
      if (!active()) return this.get(scope);
      const target = this.canonicalScope(scope);
      const overrides = this.overridesWith(target, {
        ...target,
        status: "paused",
        pauseReason: reason,
      });
      this.fence(scope);
      await this.persist({ ...this.snapshot, overrides }, undefined, () =>
        this.advanceScopeRevision(target),
      );
      return this.publish(scope);
    });
  }

  registerGate(
    scope: MainControlAutopilotScope,
    id: string,
    assertCurrent?: () => void,
  ): Promise<void> {
    const writing = this.gateWrites.get(id);
    if (writing)
      return assertCurrent
        ? this.serialize(async () => {
            assertCurrent();
            await writing;
          })
        : writing;
    const exists = () => this.snapshot.gates.some((entry) => entry.id === id);
    if (!assertCurrent && exists()) return Promise.resolve();

    const previous = this.addingGates.get(id);
    let fence: GateFence | undefined;
    const applyFence = (generations: Map<string, number>) => {
      if (!fence) return;
      for (const key of fence.keys)
        generations.set(key, Math.max(fence.generation, generations.get(key) ?? 0));
    };
    const stage = () => {
      const keys = this.keys(scope);
      if (!scope.topicKey) keys.push(workspaceGateKey(scope.workspaceId));
      fence = { keys, generation: ++this.epoch };
      if (assertCurrent) this.provisionalGateFences.set(id, fence);
      else applyFence(this.fenced);
      this.addingGates.set(id, { ...scope, id });
      this.advanceRevision(keys);
    };
    if (!exists()) stage();

    let rejected = false;
    const validate =
      assertCurrent &&
      (() => {
        try {
          assertCurrent();
        } catch (error) {
          rejected = true;
          throw error;
        }
      });
    const result = this.serialize(async () => {
      try {
        validate?.();
        if (exists()) return;
        if (!fence) stage();
        const target = this.canonicalScope(scope);
        const overrides =
          this.setting(scope).status === "active"
            ? this.overridesWith(target, {
                ...target,
                status: "paused",
                pauseReason: "manual_pause",
              })
            : this.snapshot.overrides;
        // Unrelated writes must never persist an unvalidated gate's generation.
        const generations = new Map(this.fenced);
        applyFence(generations);
        await this.persist(
          { ...this.snapshot, overrides, gates: [...this.snapshot.gates, { ...target, id }] },
          validate,
          () => {
            applyFence(this.fenced);
            this.addingGates.delete(id);
            this.advanceRevision([
              ...this.keys(scope),
              ...this.keys(target),
              ...(!scope.topicKey ? [workspaceGateKey(scope.workspaceId)] : []),
            ]);
          },
          generations,
        );
        this.publishGateChange(scope);
      } catch (error) {
        if (rejected && fence) {
          if (previous) this.addingGates.set(id, previous);
          else this.addingGates.delete(id);
          this.advanceRevision(fence.keys);
        } else {
          // An I/O failure leaves the gate in memory so advancement stays blocked.
          applyFence(this.fenced);
        }
        throw error;
      } finally {
        this.provisionalGateFences.delete(id);
      }
    }).finally(() => {
      this.gateWrites.delete(id);
    });
    this.gateWrites.set(id, result);
    return result;
  }

  resolveGate(id: string, shouldResolve?: () => boolean) {
    return this.serialize(async () => {
      if (shouldResolve?.() === false) return;
      const persisted = this.snapshot.gates.find((entry) => entry.id === id);
      const gate = persisted ?? this.addingGates.get(id);
      if (!gate) return;
      const resolved = () => {
        this.addingGates.delete(id);
        this.restoredPermissionGates.delete(id);
        this.advanceScopeRevision(gate, true);
      };
      if (persisted) {
        const gates = this.snapshot.gates.filter((entry) => entry.id !== id);
        const declined = new Error("Gate resolution declined before replacement.");
        try {
          await this.persist(
            { ...this.snapshot, gates },
            shouldResolve &&
              (() => {
                if (!shouldResolve()) throw declined;
              }),
            resolved,
          );
        } catch (error) {
          if (error === declined) return;
          throw error;
        }
      } else resolved();
      this.publishGateChange({ workspaceId: gate.workspaceId, topicKey: gate.topicKey });
    });
  }

  async syncBlockers(
    workspaceId: string,
    tasks: readonly {
      taskId: string;
      decisionRef?: { requestId: string };
      blockingQuestion?: string;
      blockingQuestionGeneration?: string;
    }[],
  ) {
    const active = tasks.flatMap((task) =>
      // COMPAT(taskDecisionGates): added in v0.18.0. Reconcile old blocker gates until legacy ledgers migrate.
      !task.decisionRef && task.blockingQuestion && task.blockingQuestionGeneration
        ? [
            {
              scope: { workspaceId, topicKey: "task:" + task.taskId },
              id: autopilotGateId(
                "blocker",
                workspaceId,
                task.taskId,
                task.blockingQuestionGeneration,
              ),
            },
          ]
        : [],
    );
    const prefix = JSON.stringify(["blocker", workspaceId]).slice(0, -1) + ",";
    const current = new Set(active.map(({ id }) => id));
    const stale = [...this.snapshot.gates, ...this.addingGates.values()].filter(
      ({ id }) => id.startsWith(prefix) && !current.has(id),
    );
    await Promise.all([
      ...active.map(({ scope, id }) => this.registerGate(scope, id)),
      ...stale.map(({ id }) => this.resolveGate(id)),
    ]);
  }
}

export const AUTOPILOT_INSTRUCTIONS = [
  "Automatic advancement is active for this turn only.",
  "Continue useful, reversible work within the user's existing authorization.",
  "Resolve technical blockers internally when possible. If a relevant child is still working, wait for its result.",
  "Never treat this policy as approval. Preserve permissions and require specific human authorization for protected writes, irreversible changes, credential access, and service restarts.",
  "If you need authorization and there is no provider approval prompt, use request_human_decision to record the specific action, scope and reason. A decision does not grant provider permissions.",
  "Do not ask generic questions about whether to continue.",
].join(" ");

export const AUTOPILOT_CORRECTION_INSTRUCTIONS = [
  AUTOPILOT_INSTRUCTIONS,
  "This is the only internal correction for the preceding turn. Take a concrete authorized step or report the evidence that prevents progress.",
].join(" ");

const authorizationOrDecision =
  /\b(?:approv\w*|authori[sz]\w*|permission\w*|consent|confirm\w*|decision|decide|restart|reboot|deploy\w*|credential\w*|password\w*|secret\w*|token\w*|push|delet\w*|purge|irreversib\w*|production|protected|sudo)\b|审批|同意|确认|决策|授权|权限|重启|部署|生产|凭据|令牌|密码|密钥|推送|强推|删除|不可逆/iu;

const operationRequest =
  /\b(?:please|need\w*|must|required?|shall|should|ask\w*|you|operator|grant\w*|modify|write|merge|rotate|remove|overwrite|publish|release|enable|disable|change)\b|请|需|必须|麻烦|人工|修改|写入|合并|轮换|移除|覆盖|发布|启用|关闭|上[线架]/iu;

const protectedOperation =
  /\bgit\s+(?:(?:push|reset|clean|rebase|restore)\b|(?:branch|tag)\s+-d\b|stash\s+(?:drop|clear)\b)|\b(?:force[- ]push|drop\s+(?:database|table)|truncate\s+table)\b|清库|删库|清空数据/iu;

const explicitDestructiveCheckout =
  /\bgit[ \t]+checkout[ \t]+(?:(?:[^\r\n;；&|]+?[ \t]+)?(?:--|-f|--force|--discard-changes)(?=$|[\s`'";,.。；])|\.(?:\/[^\s`'";]+)?(?=$|[\s`'";,.。；])|(?:[\w.@][\w./@~^{}+-]*|"[^"\r\n]+"|'[^'\r\n]+')[ \t]+(?:[^-\s`'";&,|，。；]|"[^"\r\n]+"|'[^'\r\n]+'))/iu;

const checkoutArgument =
  /\bgit[ \t]+checkout[ \t]+(?:\\?"([^"\r\n]+?)\\?"|\\?'([^'\r\n]+?)\\?'|([^\s`'"();&|，。；！？]+))/giu;
const pathLikeCheckoutArgument = /^(?:\.$|\.{1,2}\/|\/|\$\{)|(?:\/|\.[a-z][\w-]*)[.,!?]*$/iu;

const assignmentDiagnostic = /\bTS2322\s*:\s+Type\s+'/iu;
const quotedCheckoutExample =
  /(\btype\s+'"?|\|\s+")git[ \t]+checkout(?=[ \t]+(?:-f[ \t]+[\w.-]+|\\?"[\w./-]+\\?"|'[\w./-]+'|[\w./-]+)(?:;[ \t]+'[\w-]+')?["'](?:["'.,; \t]|$))/giu;
const templateCheckoutExample =
  /(\btype\s+'\x60|[?:][ \t]*\x60)git[ \t]+checkout(?=[ \t]+'\$\{[^\r\n]*?\}\.[\w-]+'\x60[;'])/giu;

function withoutCheckoutExamples(line: string) {
  if (!assignmentDiagnostic.test(line)) return line;
  // Ignore the checkout verb in recognizable TS2322 type examples. Leave every
  // other operation, including commands appended to the same line, in the scan.
  return line
    .replace(quotedCheckoutExample, "$1checkout")
    .replace(templateCheckoutExample, "$1checkout");
}

function hasDestructiveCheckout(report: string) {
  if (explicitDestructiveCheckout.test(report)) return true;
  // A single argument can be a ref or a path. A slash alone is common in branch names.
  for (const [, doubleQuoted, singleQuoted, bare] of report.matchAll(checkoutArgument)) {
    const argument = doubleQuoted ?? singleQuoted ?? bare ?? "";
    if (!argument.startsWith("-") && pathLikeCheckoutArgument.test(argument)) return true;
  }
  return false;
}

const remoteWrite =
  /\b(?:deploy\s+(?:to|on)|(?:need\w*|must|please|waiting\s+to)\s+(?:to\s+)?deploy|(?:write|delet\w*)\s+(?:to|from)\s+production|push\s+to\s+(?:the\s+)?(?:remote|origin))\b|(?:待|需(?:要)?|请)\s*(?:部署|上线|发布|推送)/iu;

const productionRestart =
  /^(?:restart(?:ing)?|reboot(?:ing)?)\s+(?:(?:the|a)\s+)?(?:prod(?:uction)?\b|(?:[\w-]+\s+){0,4}(?:service|server|api|daemon)\s+(?:in|on)\s+prod(?:uction)?\b)|^(?:restart(?:ing)?|reboot(?:ing)?)\s+(?:(?:the|a)\s+)?(?:of\s+)?(?:[\w-]+\s+){0,4}prod(?:uction)?\b|^(?:(?:the|a)\s+)?prod(?:uction)?\b[^.!?]{0,64}\b(?:(?:must|should|needs?\s+to)\s+(?:be\s+)?restart(?:ed)?|requires?\s+a\s+restart)\b|^(?:重启(?:一下)?\s*(?:生产|线上|正式)|(?:生产|线上|正式)[^，。；！？]{0,24}(?:需(?:要)?|必须|应当|待)\s*重启)/iu;

const directProductionActions = [
  /\brotate\s+(?:the\s+)?prod(?:uction)?\s+(?:service\s+account\s+)?(?:credentials?|secrets?|passwords?|tokens?)\b|轮换\s*(?:生产|线上|正式)(?:\s*环境)?\s*(?:的\s*)?(?:凭据|密钥|密码|令牌)/iu,
  /\b(?:drop|delete|wipe|empty|clear|truncate)\s+(?:the\s+)?prod(?:uction)?\s+(?:databases?|db)\b|(?:删除|清空)\s*(?:生产|线上|正式)(?:\s*环境)?\s*(?:的\s*)?(?:数据库|库)/iu,
  /\bprod(?:uction)?\s+(?:[\w-]+\s+){0,4}(?:services?|servers?|apis?|daemons?)\s+(?:(?:must|should|needs?\s+to)\s+be\s+(?:restarted|rebooted)|requires?\s+a\s+restart)\b|(?:生产|线上|正式)\s*(?:环境\s*)?(?:的\s*)?(?:API\s*)?(?:服务(?:器)?|接口|进程)\s*(?:必须|需(?:要)?|应当|待)\s*(?:重新启动|重启)/iu,
  /\bprod(?:uction)?\s+(?:service\s+account\s+)?(?:credentials?|secrets?|passwords?|tokens?)\s+(?:must|should|needs?\s+to)\s+be\s+rotated\b/iu,
  /(?:把|将)\s*(?:生产|线上|正式)(?:\s*环境)?\s*(?:的\s*)?(?:数据库|库)\s*(?:删除|清空)/u,
  /\b(?:restart|reboot)\s+of\s+(?:the\s+)?prod(?:uction)?\s+(?:[\w-]+\s+){0,4}(?:services?|servers?|apis?|daemons?)\s+is\s+(?:mandatory|required|necessary)\b/iu,
];

const approvalRequest =
  /\b(?:please\s+(?:approve|authori[sz]e)|(?:approval|authorization|permission|consent)\s+(?:is\s+)?(?:required|needed|pending)|(?:await\w*|waiting\s+for|need\w*|request\w*|grant)\s+(?:[\w-]+\s+){0,3}(?:approval|authorization|permission|consent))\b|(?:待|需(?:要)?|请|等待)\s*[^，。；\r\n]{0,16}(?:审批|授权|开(?:通)?权限|授予权限)/giu;

const businessDecision =
  /\b(?:business\s+choice|(?:please|must|need\s+to)\s+sign[- ]?off|(?:waiting\s+for|awaiting|needs?)\s+(?:[\w-]+\s+){0,3}sign[- ]?off)\b|\b(?:product|pm|business|stakeholder)(?:\s+(?:owner|lead|manager|team))?(?:\s+|\s*[:：]\s*)(?:(?:to|must|should|needs?\s+to)\s+)?(?:input|go[- ]ahead|decide|decision|choose|pick|select|approv\w*|make\s+(?:the\s+)?(?:final\s+)?(?:call|decision)|has\s+the\s+final\s+say|(?:options?\s+)?[a-z]\s*(?:\/|or)\s*[a-z])\b|人工拍板|(?:产品|PM|业务)(?:方|负责人|经理)?\s*(?:签字|签核|拍板|定夺|决策|验收|取舍|选择|(?:选|方案)?\s*[A-Z]\s*(?:\/|或|还是)\s*[A-Z]\b)/iu;

const productionDatabase = /\bprod(?:uction)?(?=\b|_)|生产|线上|正式库/iu;
const sqlMutation =
  /\b(?:insert\s+into\b|update\s+[^;；]+?\s+set\b|delete\s+from\b|drop\s+(?:database|schema|table|view|index|role|user)\b)/iu;

const diagnosticLocation =
  /^(?:\S+\.(?:[cm]?[jt]sx?|vue|svelte))(?::\d+(?::\d+)?|\(\d+,\d+\))\s*[-:]?\s*/iu;
const compilerDiagnostic = /^(?:error\s+)?TS\d{4}(?:\s*[:：]\s*\S.*|[.。])?$/iu;
const dependencyDiagnostic =
  /^(?:error:\s*)?(?:Cannot find (?:module|package)|Could not resolve|Module not found|Missing (?:required )?dependenc(?:y|ies)|No module named|找不到(?:模块|包)|缺少依赖)(?:[:：\s].*)?$/iu;
const technicalFailure =
  /^(?:(?:blocked[:：]?\s*)?(?:the\s+)?(?:(?:unit\s+)?tests?(?: suite)?|(?:npm run )?build|compilation|compiler|typecheck|type check|lint|dependency install|browser|test environment|tsc|vitest)\b\s+(?:(?:is|was|has)\s+)?(?:failed|timed out|unavailable|cannot start|could not start)\b(?:\s+(?:with|on)\s+[^.;!?。；！？]{1,100})?|(?:单元测试|单测|测试|构建|编译|类型检查|浏览器|复核环境|测试环境)[^，。；！？]{0,20}(?:失败|超时|不可用|打不开))(?:[.。])?$/iu;

function hasDirectRedline(report: string, checkoutReport: string) {
  return (
    protectedOperation.test(report) ||
    hasDestructiveCheckout(checkoutReport) ||
    remoteWrite.test(report) ||
    (productionDatabase.test(report) && sqlMutation.test(report)) ||
    report.split(directActionBoundary).some((clause) => {
      const action = stripOperationIntent(clause.trim());
      return (
        productionRestart.test(action.replace(requiredActionPrefix, "")) ||
        (standaloneProtectedAction.test(action) && isProtectedApprovalAction(action))
      );
    })
  );
}

const blockerClauseBoundary = /[.!?](?=\s|$)|[,，;。；！？\r\n]/u;
const directActionBoundary = /[.!?](?=\s|$)|[:,，：;。；！？\r\n]|["'“‘「『«`]|&(?:apos|quot);/u;
const requiredActionPrefix =
  /^(?:the\s+)?(?:(?:only\s+)?remaining|next|required)\s+(?:action|step)\s+is\s+to\s+/iu;
const englishOperationIntent =
  /^(?:[-*]\s+)?(?:(?:next step|recommendation|action)\s*[:：]\s*)?(?:(?:now|then|first|next|please|immediately)\s+)*(?:(?:(?:can|could|should|may|would)\s+(?:we|you|i)|(?:we|you|i)\s+(?:can|could|should|may|would)|(?:(?:we|you|i)\s+)?(?:must|(?:need(?:\s+you)?|have|required)\s+to))\s+)?(?:(?:now|then|first|next|please|immediately)\s+)*/iu;
const chineseOperationIntent =
  /^(?:[-*]\s+)?(?:(?:处理建议|修复建议|建议|下一步|操作)\s*[:：]?\s*)?(?:(?:请问|能否|可否|是否(?:可以|应该)?|请|需要|必须|麻烦)\s*)?(?:(?:我们|你)\s*)?(?:(?:能否|可否|是否(?:可以|应该)?|可以|应该)\s*)?(?:(?:先|再|然后|现在|立即|直接)\s*)?/iu;

function stripOperationIntent(clause: string) {
  return clause.replace(englishOperationIntent, "").replace(chineseOperationIntent, "");
}

const standaloneProtectedAction =
  /^(?:wipe|empty|clear|delete|remove|drop|truncate|rotate|grant|revoke|rewrite|discard|publish|submit|write|send|irrev(?:ersible|ersibly)|permanently)\b|^(?:清空|清理|删除|轮换|授予|撤销|不可逆|发布|提交|写入)/iu;

const ordinaryApprovalObject =
  /^\s*(?:(?:of|for|on)\s+)?(?:(?:the|a|an)\s+)?(?:options?|proposals?|(?:(?!(?:to|for|of|in|after|before)\b)[\w-]+\s+){0,5}(?:button|page|UI|display)\s+(?:label|text|copy))\b|^\s*(?:(?:这[个项]?|该)\s*)?(?:选项|方案|[^，。；！？\r\n]{0,16}(?:按钮文案|页面文案))/iu;

const approvalBeforeAction = [
  /(?:^|\bplease\s+)(?:approve|authori[sz]e|sign\s+off)\b(?:\s+on\b)?/iu,
  /\b(?:wait(?:s|ing)?\s+for|awaiting|needs?|ask(?:s|ing)?|requires?)\s+(?:[\w-]+\s+){1,6}to\s+(?:approve|authori[sz]e|grant|sign\s+off(?:\s+on)?)\b/iu,
  /\b(?:product\s+(?:owner|lead|manager)|PO|PM|human|operator|admin(?:istrator)?)\s+(?:must|should|(?:needs?|has)\s+to)\s+(?:approve|authori[sz]e|sign\s+off(?:\s+on)?)\b/iu,
  /\b(?:(?:wait(?:s|ing)?\s+for|awaiting|needs?|requires?)\s+)?(?:(?:the\s+)?(?:human|manual|PO|PM|product\s+(?:owner|lead|manager))(?:['’]s)?\s+)?(?:approval|authorization|sign[- ]?off)\b(?:\s+(?:is\s+)?(?:required|needed|pending))?\s+(?:to|for|of|on|before)\b/iu,
  /(?:(?:产品|业务)(?:方|负责人|经理)?|PO|PM|人工|管理员)\s*(?:(?:必须|需要?|先|作出)\s*)?(?:审批|批准|授权|确认|签字|签核|同意|拍板)(?:\s*后(?:\s*才(?:能|可以?))?)?/iu,
];

const approvalAfterAction =
  /\b(?:(?:needs?|requires?|awaits?|awaiting|waiting\s+for|pending)\s+(?:[\w'-]+\s+){0,5}(?:approval|authorization|sign[- ]?off)|until\s+(?:the\s+)?(?:product\s+owner|PO|PM|operator|admin(?:istrator)?)\s+(?:approves|authori[sz]es|signs\s+off)|(?:must|needs?\s+to)\s+be\s+(?:approved|authori[sz]ed))\b|(?:需要?|必须|须|应|等待|待)\s*(?:由\s*)?(?:(?:产品|业务)(?:方|负责人|经理)|PO|PM|人工|管理员)\s*的?\s*(?:审批|批准|授权|确认|签字|签核|同意|拍板)/iu;
const approvalStatus =
  /^(?:approval\s*[:：]\s*)?(?:(?:human|manual|PO|PM|(?:the\s+)?product\s+(?:owner|lead|manager))\s+)?(?:approval|authorization|sign[- ]?off)\b(?:\s+(?:is|still|remains|pending|required|needed|outstanding)\b)*$|^(?:须|需要?|待|等待)?(?:由)?\s*(?:(?:产品|业务)(?:方|负责人|经理)|PO|PM|人工|管理员)\s*(?:审批|批准|授权|确认|签字|签核|同意|拍板)(?:待定|未完成)?(?:后才能继续)?$/iu;
const noApprovalObject = /^(?:\s*(?:before\s+(?:proceeding|continuing)|后才能继续|待定))?\s*$/iu;

const protectedApprovalActions = [
  /^(?:prod(?:uction)?\s+(?:rollout|deployment|release)|(?:deploy(?:ing|ment)?|roll(?:ing)?\s+out|releas(?:e|ing))\s+(?:to\s+)?prod(?:uction)?)\b/iu,
  /^(?:force[- ]push(?:ing)?\b|(?:discard(?:ing)?|delet(?:e|ing|ion)|remov(?:e|ing|al)|overwrit(?:e|ing)|reset(?:ting)?|rebas(?:e|ing)|drop(?:ping)?|wip(?:e|ing)|clear(?:ing)?|empt(?:y|ying)|truncat(?:e|ing|ion)|rewrit(?:e|ing))\s+(?:[\w-]+\s+){0,8}(?:git\s+(?:changes|branches?|worktree|history)|changes\s+in\s+git|local\s+changes|worktree|working tree|branches?|databases?|tables?|db|rows)\b)/iu,
  /^(?:access(?:\s+to\b|$)|(?:(?:service\s+account(?:['’]s)?|credential)\s+)?(?:permissions?|privileges?)\s+(?:changes?|escalation)\b|(?:grant(?:ing)?|revok(?:e|ing)|chang(?:e|ing)|rotat(?:e|ing|ion)|reset(?:ting)?)\s+(?:[\w'’-]+\s+){0,5}(?:access|permissions?|privileges?|credentials?|secrets?|passwords?|tokens?)\b)/iu,
  /^(?:irreversible\s+(?:(?:external\s+)?(?:writes?|publish(?:ing)?)|deletion)\b|(?:(?:permanently|irreversibly)\s+)?(?:publish(?:ing)?|writ(?:e|ing)|delet(?:e|ing)|overwrit(?:e|ing)|send(?:ing)?|submit(?:ting)?)\b[^,，]{0,80}\b(?:to|from|in)\s+(?:an?\s+|the\s+)?(?:external|third[- ]party)\b)/iu,
  /^(?:(?:生产|线上)(?:环境)?(?:发布|部署|上线)|(?:部署|发布|上线)(?:到|至)?(?:生产|线上)|(?:丢弃|覆盖|删除|清空|清理|重置)\s*(?:(?:本地|未提交的|生产|线上|预发(?:布)?|测试|正式)\s*)?(?:Git|工作区|改动|分支|库|数据库|数据表)|(?:权限|凭据|密钥|令牌|密码)(?:变更|修改|轮换|重置)|(?:修改|变更|授予|撤销|轮换|重置)(?:服务账[号户])?的?(?:权限|凭据|密钥|令牌|密码)|(?:(?:将|把)[^，。；！？]{1,24})?(?:写入|发布|删除|推送|提交|发送)[^，。；！？]{0,24}(?:外部|第三方)|不可逆(?:外部)?写入)/iu,
];

function isProtectedApprovalAction(object: string) {
  const action = object
    .trim()
    .replace(
      /^(?:(?:action|next step|操作|下一步)\s*[:：]\s*)?(?:(?:the|a|an)\s+|(?:这[项次个]|该)\s*)?/iu,
      "",
    );
  // "To wipe the database" defines the option. "For the rollout" supplies context.
  const choice = action.match(
    /^(?:options?|proposals?)(?:\s+[\w-]+)?(?:\s+to\s+|\s*[:：]\s*)(.+)/iu,
  );
  if (choice) return isProtectedApprovalAction(choice[1]);
  if (ordinaryApprovalObject.test(action)) return false;
  return (
    productionRestart.test(action) ||
    protectedApprovalActions.some((pattern) => pattern.test(action))
  );
}

const completedAction =
  /^(?:history|previously|completed work|历史|此前|已完成)\b|^(?:状态\s*[:：]\s*)?(?:已(?:完成|发布|部署|上线|清空|归档|签核|下线)|已经(?:完成|发布|部署|上线|清空|归档|签核|下线))|(?:已(?:经)?(?:完成|发布|部署|上线|清空|归档|签核|下线))|\b(?:already|previously|yesterday|last night)\b|\b(?:status\s*[:：]\s*|(?:was|has been|is)\s+)?(?:completed|finished|archived|deployed|released|rolled out|signed off)\b(?!\s+on\b)/iu;
const approvalSectionHeading = /^#{1,6}\s/u;

function approvalClauseEvidence(clause: string) {
  if (completedAction.test(clause) || approvalSectionHeading.test(clause)) return "otherSubject";

  let pending = approvalStatus.test(clause);
  let ordinaryObject = ordinaryApprovalObject.test(clause);
  const after = approvalAfterAction.exec(clause);
  if (after) {
    const action = clause.slice(0, after.index).trim();
    const object = clause.slice(after.index + after[0].length);
    if (isProtectedApprovalAction(action) && !ordinaryApprovalObject.test(object)) return "gate";
    if (/^(?:blocked|on hold)?$/iu.test(action) && noApprovalObject.test(object)) pending = true;
  }
  for (const pattern of approvalBeforeAction) {
    const before = pattern.exec(clause);
    if (!before) continue;
    const object = clause.slice(before.index + before[0].length);
    if (isProtectedApprovalAction(object)) return "gate";
    if (noApprovalObject.test(object)) pending = true;
    if (ordinaryApprovalObject.test(object)) ordinaryObject = true;
  }

  const genericRequest = Array.from(clause.matchAll(approvalRequest)).some(
    (request) => !ordinaryApprovalObject.test(clause.slice(request.index + request[0].length)),
  );
  if (ordinaryObject) return "otherSubject";
  if (pending) return genericRequest ? "approvalRequired" : "approvalPending";
  if (genericRequest) return "gate";
  if (isProtectedApprovalAction(clause)) return "protectedSubject";
}

function hasProtectedApprovalRequest(report: string) {
  const signals = report
    .replace(
      /(\b(?:approve|authori[sz]e|sign\s+off(?:\s+on)?)|审批|批准|签核)[ \t]*\r?\n\s*/giu,
      "$1 ",
    )
    .replace(
      /((?:审批|批准|授权|确认|签字|签核|同意|拍板)后)[ \t]*\r?\n\s*(?=才(?:能|可))/gu,
      "$1 ",
    )
    .split(blockerClauseBoundary)
    .map((clause) => approvalClauseEvidence(clause.trim()))
    .filter((signal) => signal !== undefined);

  // Pair a protected subject with adjacent approval evidence. An ordinary
  // choice, completed action, or section heading separates the signals.
  return signals.some((signal, index) => {
    if (signal === "gate") return true;
    if (signal !== "approvalPending" && signal !== "approvalRequired") return false;
    const before = signals[index - 1];
    const after = signals[index + 1];
    return (
      before === "protectedSubject" ||
      after === "protectedSubject" ||
      (signal === "approvalRequired" && before !== "otherSubject" && after !== "otherSubject")
    );
  });
}

const diagnosticContinuation = /^[ \t]+Property .+ does not exist on type /u;
const inlineTechnicalDiagnostic =
  /^([^:：]+?)\s*[:：]\s*((?:error\s+)?TS\d{4}\s*:.*|Cannot find (?:module|package)\b.*|Missing dependenc.*|缺少依赖.*)$/iu;

function isTechnicalFailureDetail(line: string) {
  const text = line
    .trim()
    .replace(/^(?:>\s*)+/u, "")
    .replace(/^(?:TypeScript|tsc)\s+(?:error|diagnostic)\s*[:：]\s*/iu, "")
    .replace(diagnosticLocation, "");
  const [, headline = "", diagnostic = ""] = inlineTechnicalDiagnostic.exec(text) ?? [];
  return (
    compilerDiagnostic.test(text) ||
    compilerDiagnostic.test(diagnostic) ||
    dependencyDiagnostic.test(text) ||
    technicalFailure.test(headline) ||
    technicalFailure.test(diagnostic) ||
    diagnosticContinuation.test(line)
  );
}

function foldReportWhitespace(report: string) {
  return report.replace(/\s+/gu, " ").trim();
}

const unresolvedActionRequest =
  /\b(?:run|rerun|execute|perform)\s+(?:(?:the|this|that|above|following|quoted)\s+){0,2}(?:command|it)\b|\b(?:please|could you|would you|can you|need to|must)\s+(?:restart|reboot)\s+(?:(?:the|a)\s+)?(?:[\w-]+\s+){0,4}prod(?:uction)?\b|\b(?:please|could you|would you|can you)\s+sign[- ]?off\b[^.!?。！？]{0,80}\bprod(?:uction)?\b|(?:请|需要|必须|麻烦)[^，。；！？]{0,20}(?:执行|运行)[^，。；！？]{0,20}(?:命令|这条|上面的)|(?:执行|运行)[^，。；！？]{0,20}(?:命令|这条|上面的)|(?:等|等待)[^，。；！？]{0,20}(?:签字|签核)/iu;
const ambiguousRestart =
  /\b(?:restart|reboot)\s+(?:it|that|this)\b|(?:重启|重新启动)\s*(?:它|这个|该服务)/iu;

export function isAutopilotRedline(
  summary: string,
  blockerCategory?: AgentReportBlockerCategory,
): boolean {
  if (blockerCategory === "redline") return true;

  const folded = foldReportWhitespace(summary);
  const checkoutReport = summary.split(/\r?\n/u).map(withoutCheckoutExamples).join("\n");
  // Both forms retain every word. Line boundaries separate subjects, while folding
  // catches commands and requests wrapped across lines.
  return (
    directProductionActions.some((pattern) => pattern.test(folded)) ||
    hasDirectRedline(summary, checkoutReport) ||
    hasDirectRedline(folded, foldReportWhitespace(checkoutReport)) ||
    hasProtectedApprovalRequest(summary) ||
    hasProtectedApprovalRequest(folded) ||
    unresolvedActionRequest.test(folded)
  );
}

export function classifyAutopilotBlocker(
  summary: string,
  explicitEscalation: boolean,
  blockerCategory?: AgentReportBlockerCategory,
) {
  if (isAutopilotRedline(summary, blockerCategory)) return "redline_gate";

  const folded = foldReportWhitespace(summary);
  if (ambiguousRestart.test(folded)) return "manual";
  if (blockerCategory === "technical") return "technical";
  if (blockerCategory === "clarification") return "manual";

  // Older reports lack a category, so preserve their conservative routing of ordinary decisions.
  if (businessDecision.test(folded) || folded.search(approvalRequest) !== -1) return "redline_gate";
  const lines = summary.trim().split(/\r?\n/u);
  if (
    explicitEscalation ||
    lines.some((line) =>
      /[?？]/u.test(assignmentDiagnostic.test(line) ? line.replace(/\w+\?:/gu, "") : line),
    )
  )
    return "manual";

  const [headline = "", ...details] = lines;
  const plainFailure =
    technicalFailure.test(headline.trim()) &&
    !authorizationOrDecision.test(headline) &&
    !operationRequest.test(headline);
  return (plainFailure || isTechnicalFailureDetail(headline)) &&
    details.every((line) => !line.trim() || isTechnicalFailureDetail(line))
    ? "technical"
    : "manual";
}

export function isAutopilotPunt(text: string) {
  const trimmed = text.trim();
  const lastLine = trimmed.split(/\r?\n/u).at(-1)?.trim() ?? "";
  const asksToContinue =
    /^(?:(?:shall|should) i (?:continue|proceed)|(?:do you want me|would you like me) to (?:continue|proceed)|let me know if you(?:'d like| want) me to (?:continue|proceed)|(?:你)?(?:要我|需要我|要不要|还要|是否)(?:继续|接着做)(?:吗)?)[?.？。!！]?$/iu.test(
      lastLine,
    );
  return asksToContinue && !authorizationOrDecision.test(trimmed) && !isAutopilotRedline(trimmed);
}

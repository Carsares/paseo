import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
    return Math.max(
      this.fenced.get(workspaceGateKey(scope.workspaceId)) ?? 0,
      ...this.affectedKeys(scope).map((key) => this.fenced.get(key) ?? 0),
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

  private async persist(next: StoredState, assertCurrent?: () => void, onCommit?: () => void) {
    await writeJsonFileAtomic(
      this.file,
      {
        ...next,
        generations: Object.fromEntries(this.fenced),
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

  registerGate(scope: MainControlAutopilotScope, id: string) {
    const gate = { ...scope, id };
    const writing = this.gateWrites.get(id);
    if (writing) return writing;
    if (this.snapshot.gates.some((entry) => entry.id === id)) return Promise.resolve();
    const generation = this.fence(scope);
    if (!scope.topicKey) this.fenced.set(workspaceGateKey(scope.workspaceId), generation);
    this.addingGates.set(id, gate);
    this.advanceScopeRevision(scope, true);
    const result = this.serialize(async () => {
      const target = this.canonicalScope(scope);
      const overrides =
        this.setting(scope).status === "active"
          ? this.overridesWith(target, {
              ...target,
              status: "paused",
              pauseReason: "manual_pause",
            })
          : this.snapshot.overrides;
      await this.persist(
        { ...this.snapshot, overrides, gates: [...this.snapshot.gates, { ...target, id }] },
        undefined,
        () => {
          this.addingGates.delete(id);
          this.advanceRevision([
            ...this.keys(scope),
            ...this.keys(target),
            ...(!scope.topicKey ? [workspaceGateKey(scope.workspaceId)] : []),
          ]);
        },
      );
      this.publishGateChange(scope);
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
      blockingQuestion?: string;
      blockingQuestionGeneration?: string;
    }[],
  ) {
    const active = tasks.flatMap((task) =>
      task.blockingQuestion && task.blockingQuestionGeneration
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
  /\bgit[ \t]+checkout[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s`'"();&|，。；！？]+))/giu;
const pathLikeCheckoutArgument = /^(?:\.$|\.{1,2}\/|\/)|(?:\/|\.[a-z][\w-]*)[.,!?]*$/iu;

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

const approvalRequest =
  /\b(?:please\s+(?:approve|authori[sz]e)|(?:approval|authorization|permission|consent)\s+(?:is\s+)?(?:required|needed|pending)|(?:await\w*|waiting\s+for|need\w*|request\w*|grant)\s+(?:[\w-]+\s+){0,3}(?:approval|authorization|permission|consent))\b|(?:待|需(?:要)?|请|等待)\s*[^，。；\r\n]{0,16}(?:审批|授权|开(?:通)?权限|授予权限)/iu;

const businessDecision =
  /\b(?:business\s+choice|sign[- ]?off)\b|\b(?:product|pm|business|stakeholder)(?:\s+(?:owner|lead|manager|team))?(?:\s+|\s*[:：]\s*)(?:(?:to|must|should|needs?\s+to)\s+)?(?:input|go[- ]ahead|decide|decision|choose|pick|select|approv\w*|make\s+(?:the\s+)?(?:final\s+)?(?:call|decision)|has\s+the\s+final\s+say|(?:options?\s+)?[a-z]\s*(?:\/|or)\s*[a-z])\b|人工拍板|(?:产品|PM|业务)(?:方|负责人|经理)?\s*(?:签字|签核|拍板|定夺|决策|验收|取舍|选择|(?:选|方案)?\s*[A-Z]\s*(?:\/|或|还是)\s*[A-Z]\b)/iu;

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

function withoutDiagnosticIdentifiers(line: string) {
  const diagnostic = line
    .replace(diagnosticLocation, "")
    .replace(
      /\b((?:cannot find (?:module|package)|could not resolve|module not found|missing (?:required )?dependency|no module named)\s*:?\s*)(['"])([@\w./-]+)\2/giu,
      "$1",
    );

  const assignment = /^(?:error\s+)?TS2322:\s+Type\s+(?=')/iu.exec(diagnostic);
  if (assignment) {
    // The diagnostic uses outer apostrophes. A template interpolation can contain
    // its own quotes, bracketed types, or nested templates.
    const quote = /["'`]/u;
    const bracketClosers = new Map([
      ["{", "}"],
      ["(", ")"],
      ["[", "]"],
    ]);
    const quotedTypeEnd = (start: number) => {
      const closers: string[] = [];
      for (let index = start + 1; index < diagnostic.length; index++) {
        const character = diagnostic.charAt(index);
        const closer = closers.at(-1) ?? "'";
        if (/[\r\n]/u.test(character)) return;
        if (character === closer) {
          if (closers.length === 0) return index + 1;
          closers.pop();
          continue;
        }

        if (closers.length > 0 && quote.test(closer)) {
          if (character === "\\") {
            index++;
            if (/[\r\n]/u.test(diagnostic.charAt(index))) return;
          } else if (closer === "`" && diagnostic.startsWith("${", index)) {
            closers.push("}");
            index++;
          }
          continue;
        }

        if (quote.test(character)) {
          closers.push(character);
        } else if (character === "\\") {
          return;
        } else if (closers.length > 0) {
          const bracketCloser = bracketClosers.get(character);
          if (bracketCloser) closers.push(bracketCloser);
          else if ("}])".includes(character)) return;
        }
      }
    };

    const sourceEnd = quotedTypeEnd(assignment[0].length);
    if (sourceEnd === undefined) return diagnostic;
    const relation = /^\s+is not assignable to type\s+(?=')/iu.exec(diagnostic.slice(sourceEnd));
    if (!relation) return diagnostic;
    const targetEnd = quotedTypeEnd(sourceEnd + relation[0].length);
    if (targetEnd === undefined) return diagnostic;
    const suffix = diagnostic.slice(targetEnd);
    if (suffix && !/^[.;。；]/u.test(suffix)) return diagnostic;
    return assignment[0] + relation[0] + suffix;
  }

  return diagnostic.replace(
    /^((?:error\s+)?TS\d{4}:\s+(?:Type|Property|Argument of type)\s+)(?:'[^'\r\n]*'|"[^"\r\n]*")(?=\s+(?:is|does|has|cannot)\b)/iu,
    "$1",
  );
}

export function classifyAutopilotBlocker(summary: string, explicitEscalation: boolean) {
  const [first = "", ...rest] = summary.trim().split(/\s*\r?\n\s*/u);
  const inline = first.match(
    /^([^:：]+?)\s*[:：]\s*((?:error\s+)?TS\d{4}\s*:.*|Cannot find (?:module|package)\b.*|Missing dependenc.*|缺少依赖.*)$/iu,
  );
  const [, possibleHeadline, possibleDiagnostic] = inline ?? [];
  const split = possibleHeadline && possibleDiagnostic && technicalFailure.test(possibleHeadline);
  const headline = split ? possibleHeadline : first;
  const diagnostics = split ? [possibleDiagnostic, ...rest] : rest;
  const lines = [headline, ...diagnostics].map(withoutDiagnosticIdentifiers);
  const report = lines.join("\n");
  if (
    protectedOperation.test(report) ||
    hasDestructiveCheckout(report) ||
    remoteWrite.test(report) ||
    approvalRequest.test(report) ||
    businessDecision.test(report) ||
    (productionDatabase.test(report) && sqlMutation.test(report))
  )
    return "redline_gate";

  // A bare technical report has evidence of a specific mechanical failure and asks no question.
  if (
    explicitEscalation ||
    /[?？]/u.test(report) ||
    lines.some(
      (line) =>
        authorizationOrDecision.test(line) ||
        operationRequest.test(line.replace(/^Missing required dependenc/iu, "Missing dependenc")),
    )
  )
    return "manual";
  const isDiagnostic = (line: string) =>
    compilerDiagnostic.test(line) || dependencyDiagnostic.test(line);
  return (technicalFailure.test(headline) ||
    isDiagnostic(headline.replace(diagnosticLocation, ""))) &&
    diagnostics.every((line) => isDiagnostic(line.replace(diagnosticLocation, "")))
    ? "technical"
    : "manual";
}

export function isAutopilotPunt(text: string) {
  const trimmed = text.trim();
  if (authorizationOrDecision.test(trimmed)) return false;
  const lastLine = trimmed.split(/\r?\n/u).at(-1)?.trim() ?? "";
  return /^(?:(?:shall|should) i (?:continue|proceed)|(?:do you want me|would you like me) to (?:continue|proceed)|let me know if you(?:'d like| want) me to (?:continue|proceed)|(?:你)?(?:要我|需要我|要不要|还要|是否)(?:继续|接着做)(?:吗)?)[?.？。!！]?$/iu.test(
    lastLine,
  );
}

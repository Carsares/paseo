import type { WorkspaceTask } from "./task-ledger/index.js";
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

function isRetiredDecisionGate(gate: Gate): boolean {
  if (gate.id.startsWith('["blocker",')) return true;
  if (!gate.id.startsWith('["durable",')) return false;
  // COMPAT(retiredDecisionGates): historical durable IDs share this prefix.
  // Peer messaging is the only system authorization that wrote a durable gate.
  const authorizationPrefix = JSON.stringify(["durable", gate.workspaceId, "peer-auth:"]).slice(
    0,
    -2,
  );
  return !gate.id.startsWith(authorizationPrefix);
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
      if (isRetiredDecisionGate(gate)) continue;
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
      !isRetiredDecisionGate(gate) &&
      gate.workspaceId === scope.workspaceId &&
      (!gate.topicKey || this.sameScope(gate, scope))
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
    _tasks: readonly {
      taskId: string;
      decisionRef?: { requestId: string };
      blockingQuestion?: string;
      blockingQuestionGeneration?: string;
    }[],
  ) {
    const prefix = JSON.stringify(["blocker", workspaceId]).slice(0, -1) + ",";
    const stale = [...this.snapshot.gates, ...this.addingGates.values()].filter(({ id }) =>
      id.startsWith(prefix),
    );
    await Promise.all(stale.map(({ id }) => this.resolveGate(id)));
  }
}

export const AUTOPILOT_INSTRUCTIONS = [
  "Automatic advancement is active for this turn only.",
  "Continue useful, reversible work within the user's existing authorization.",
  "Resolve technical blockers internally when possible. If a relevant child is still working, wait for its result.",
  "Never treat this policy as approval. Preserve permissions and require specific human authorization for protected writes, irreversible changes, credential access, and service restarts.",
  "If you need user authorization, state the specific action, scope and reason in Main Control and wait for an explicit reply. Leave system authorization items and provider permission requests to the user.",
  "For delegated phases, set the agent label orchestrationPhase to impl, gate, review_r1, repair, or review_r2.",
  "For a write task, record closure.writeScope in the task ledger before work: local for local changes, remote for any operation with remote side effects. On completion record changed files or a verification result.",
  "Handle technical blockers by repairing or reassigning internally. For clarification, consult the original task and its decisions before asking the user.",
  "Do not ask generic questions about whether to continue.",
].join(" ");

export const AUTOPILOT_CORRECTION_INSTRUCTIONS = [
  AUTOPILOT_INSTRUCTIONS,
  "This is the only internal correction for the preceding turn. Inspect the existing deliverable and record its evidence in the task ledger. Never repeat a write to obtain evidence.",
].join(" ");

export function needsDeliveryEvidence(task: Readonly<WorkspaceTask>): boolean {
  return (
    task.status === "completed" &&
    task.closure?.writeScope === "local" &&
    !task.decisionRef &&
    !task.blockingQuestion &&
    !task.touchedFiles?.length &&
    task.closure.verification?.state !== "passed"
  );
}

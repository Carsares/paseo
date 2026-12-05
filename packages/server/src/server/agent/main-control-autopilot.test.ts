import { promises as fs } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  autopilotGateId,
  needsDeliveryEvidence,
  MainControlAutopilot,
} from "./main-control-autopilot.js";

test("checks inherited activation against the queued workspace update", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  await store.load();
  const workspace = { workspaceId: "workspace" };
  const topic = { ...workspace, topicKey: "task:topic" };
  const refuseActivation = vi.fn(() => {
    throw new Error("Unsupported");
  });
  await store.update(topic, "disable");
  await expect(
    store.update(topic, "inherit", undefined, undefined, undefined, refuseActivation),
  ).resolves.toMatchObject({ status: "off", inherited: true });
  expect(refuseActivation).not.toHaveBeenCalled();
  await store.update(topic, "disable");
  const enabling = store.update(workspace, "enable");
  const inherited = store.update(
    topic,
    "inherit",
    undefined,
    undefined,
    undefined,
    refuseActivation,
  );
  await expect(inherited).rejects.toThrow("Unsupported");
  await enabling;
  expect(store.get(topic)).toMatchObject({ status: "off" });
  expect(store.get(topic).inherited).toBeUndefined();
});

test("checks the expected revision before a queued pause fences or stops an inherited topic", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  await store.load();
  const workspace = { workspaceId: "workspace" };
  const topic = { ...workspace, topicKey: "msg:topic" };
  await store.update(workspace, "enable");
  const active = store.get(topic);
  await store.update(workspace, "pause");
  const paused = store.get(topic);
  expect(paused.revision).toBeGreaterThan(active.revision);
  const resume = store.update(workspace, "resume");
  const stop = vi.fn(async () => true);
  const capture = vi.fn(() => []);
  const stale = store.update(topic, "pause", undefined, stop, capture, undefined, paused.revision);
  await expect(stale).rejects.toThrow("Automatic advancement changed.");
  await resume;
  const resumed = store.get(topic);
  expect(resumed).toMatchObject({ status: "active", inherited: true });
  expect(resumed.revision).toBeGreaterThan(paused.revision);
  expect(store.generation(topic)).toBe(store.generation(workspace));
  expect(capture).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();

  const state = await store.update(
    topic,
    "pause",
    undefined,
    stop,
    capture,
    undefined,
    resumed.revision,
  );
  expect(state).toMatchObject({ status: "paused", pauseReason: "manual_pause" });
  expect(state.revision).toBeGreaterThan(resumed.revision);
  expect(state.pausePending).toBeUndefined();
  expect(capture).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});

test("topic promotion and restart each retire revisions without changing the effective setting", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  await store.load();
  const workspace = { workspaceId: "workspace" };
  const root = { ...workspace, topicKey: "msg:root" };
  const task = { ...workspace, topicKey: "task:assigned" };
  const sibling = { ...workspace, topicKey: "task:other" };
  const tasks = [{ taskId: "assigned", rootMessageId: "root" }];
  await store.update(workspace, "enable");
  const observed = store.get(root);
  const other = store.get(sibling);
  store.bindTopics(workspace.workspaceId, tasks);
  const promoted = store.get(root);
  expect(promoted).toMatchObject({ ...task, status: "active", inherited: true });
  expect(promoted.revision).toBeGreaterThan(observed.revision);
  expect(store.get(task)).toEqual(promoted);
  expect(store.get(sibling)).toEqual(other);
  await expect(
    store.update(root, "pause", undefined, undefined, undefined, undefined, observed.revision),
  ).rejects.toThrow("Automatic advancement changed.");

  const reopened = new MainControlAutopilot(home);
  await reopened.load();
  expect(reopened.get(root).revision).toBeGreaterThan(promoted.revision);
  reopened.bindTopics(workspace.workspaceId, tasks);
  await expect(
    reopened.update(root, "pause", undefined, undefined, undefined, undefined, promoted.revision),
  ).rejects.toThrow("Automatic advancement changed.");
  await expect(reopened.update(root, "pause")).resolves.toMatchObject({
    ...task,
    status: "paused",
  });
});

test("lists only canonical independent settings and unconfirmed topic stops", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  await store.load();
  const workspace = { workspaceId: "workspace" };
  const active = { ...workspace, topicKey: "msg:root" };
  const pending = { ...workspace, topicKey: "msg:pending" };
  await store.update(workspace, "enable");
  await store.update(active, "enable");
  await store.update(pending, "pause", undefined, async () => false);
  await store.update({ workspaceId: "another", topicKey: "task:outside" }, "enable");
  store.bindTopics(workspace.workspaceId, [
    { taskId: "active", rootMessageId: "root" },
    { taskId: "pending", rootMessageId: "pending" },
  ]);
  expect(store.topicStopKeys(workspace.workspaceId)).toEqual(["task:active", "task:pending"]);
  await store.update(pending, "pause", undefined, async () => true);
  await store.update(active, "disable");
  expect(store.topicStopKeys(workspace.workspaceId)).toEqual([]);
});

test("persists independent topic overrides and invalidates inherited leases before writing", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  await store.load();
  const workspace = { workspaceId: "a" };
  const inherited = { ...workspace, topicKey: "msg:one" };
  const overridden = { ...workspace, topicKey: "task:two" };
  const other = { workspaceId: "b", topicKey: "msg:one" };
  expect(store.get(inherited)).toMatchObject({ status: "off", inherited: true });
  await Promise.all([store.update(workspace, "enable"), store.update(overridden, "enable")]);
  const inheritedLease = store.activeLease(inherited);
  const explicitLease = store.activeLease(overridden);
  expect(inheritedLease?.()).toBe(true);
  expect(explicitLease?.()).toBe(true);
  const pausing = store.update(workspace, "pause");
  expect(inheritedLease?.()).toBe(false);
  expect(explicitLease?.()).toBe(true);
  await pausing;
  await store.registerGate(overridden, "provider:one");
  await store.registerGate(overridden, "report:two");
  const restarted = new MainControlAutopilot(home);
  await restarted.load();
  expect(restarted.get(inherited)).toMatchObject({
    status: "paused",
    pauseReason: "manual_pause",
    inherited: true,
  });
  expect(restarted.get(overridden)).toMatchObject({
    status: "paused",
    pauseReason: "redline_gate",
  });
  expect(restarted.get(other)).toMatchObject({ status: "off", inherited: true });
  await expect(restarted.update(overridden, "resume")).rejects.toThrow("pending authorization");
  await restarted.resolveGate("report:two");
  await expect(restarted.update(overridden, "resume")).rejects.toThrow("pending authorization");
  await restarted.resolveGate("provider:one");
  await expect(restarted.update(overridden, "inherit")).resolves.toMatchObject({
    status: "paused",
    inherited: true,
  });
});

test("uses the persisted root override when a task binds and clears both keys on inherit", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const workspaceId = "workspace";
  const root = { workspaceId, topicKey: "msg:root" };
  const task = { workspaceId, topicKey: "task:assigned" };
  const tasks = [{ taskId: "assigned", rootMessageId: "root" }];
  const store = new MainControlAutopilot(home);
  await store.load();
  await store.update({ workspaceId }, "enable");
  await store.update(root, "pause");

  const restarted = new MainControlAutopilot(home);
  await restarted.load();
  restarted.bindTopics(workspaceId, tasks);
  expect(restarted.get(root)).toEqual({
    ...task,
    status: "paused",
    pauseReason: "manual_pause",
    revision: expect.any(Number),
  });
  expect(restarted.activeLease(task)).toBeUndefined();
  await expect(restarted.update(task, "inherit")).resolves.toEqual({
    ...task,
    status: "active",
    inherited: true,
    revision: expect.any(Number),
  });

  await store.load();
  store.bindTopics(workspaceId, tasks);
  expect(store.get(root)).toEqual({
    ...task,
    status: "active",
    inherited: true,
    revision: expect.any(Number),
  });
});

test.each(["pause-first", "gate-first"])(
  "approval and pause keep the exact topic gated (%s)",
  async (order) => {
    const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const store = new MainControlAutopilot(home);
    const workspace = { workspaceId: "workspace" };
    const topic = { ...workspace, topicKey: "msg:topic" };
    await store.update(workspace, "enable");

    const pause = () => store.update(workspace, "pause");
    const gate = () => store.registerGate(topic, "new-permission");
    await Promise.all(order === "pause-first" ? [pause(), gate()] : [gate(), pause()]);
    expect(store.get(topic)).toMatchObject({ status: "paused", pauseReason: "redline_gate" });
    for (const action of ["disable", "inherit", "resume", "enable"] as const)
      await expect(store.update(topic, action)).rejects.toThrow("pending authorization");
    await store.resolveGate("old-permission");
    expect(store.get(topic).pauseReason).toBe("redline_gate");
    await store.resolveGate("new-permission");
    await expect(store.update(topic, "resume")).resolves.toMatchObject({ status: "active" });
  },
);

test("rejects stale gate evidence after the temporary file is written and permits retry", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  const scope = { workspaceId: "workspace" };
  const file = join(home, "main-control-autopilot.json");
  await store.update(scope, "enable");
  const original = await readFile(file, "utf8");
  const generation = store.generation(scope);
  const lease = store.activeLease(scope);
  const observe = vi.fn();
  ctx.onTestFinished(store.observe(observe));

  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
    await writeFile(...args);
    written.resolve();
    await release.promise;
  });
  ctx.onTestFinished(() => {
    release.resolve();
    write.mockRestore();
  });
  const stale = new Error("Gate evidence revoked");
  let current = true;
  const assertCurrent = vi.fn(() => {
    if (!current) throw stale;
  });
  const registering = store.registerGate(scope, "guarded", assertCurrent);
  const duplicate = store.registerGate(scope, "guarded");
  const rejection = expect(registering).rejects.toBe(stale);
  expect(duplicate).toBe(registering);
  await written.promise;
  expect(assertCurrent).toHaveBeenCalledOnce();
  expect(store.get(scope).pauseReason).toBe("redline_gate");
  expect(lease?.()).toBe(false);
  expect(await readFile(file, "utf8")).toBe(original);

  current = false;
  release.resolve();
  await rejection;
  expect(assertCurrent).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledOnce();
  expect(await fs.readdir(home)).toEqual(["main-control-autopilot.json"]);
  expect(await readFile(file, "utf8")).toBe(original);
  expect(store.get(scope).status).toBe("active");
  expect(store.generation(scope)).toBe(generation);
  expect(lease?.()).toBe(true);
  expect(observe).not.toHaveBeenCalled();

  current = true;
  await Promise.all([
    store.registerGate(scope, "guarded", assertCurrent),
    store.registerGate(scope, "guarded", assertCurrent),
  ]);
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(await readFile(file, "utf8")).gates).toEqual([{ ...scope, id: "guarded" }]);
  expect(store.get(scope).pauseReason).toBe("redline_gate");
  expect(lease?.()).toBe(false);

  current = false;
  await expect(store.registerGate(scope, "guarded", assertCurrent)).rejects.toBe(stale);
  expect(write).toHaveBeenCalledTimes(2);
  expect(store.get(scope).pauseReason).toBe("redline_gate");
});

test("rejects queued gate evidence without persisting a provisional generation or discarding an independent gate", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  const scope = { workspaceId: "workspace", topicKey: "task:topic" };
  const file = join(home, "main-control-autopilot.json");
  await store.update(scope, "enable");
  await store.registerGate(scope, "existing");
  const generation = store.generation(scope);

  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
    await writeFile(...args);
    written.resolve();
    await release.promise;
  });
  ctx.onTestFinished(() => {
    release.resolve();
    write.mockRestore();
  });
  const preceding = store.update({ workspaceId: "other" }, "enable");
  const assertCurrent = vi.fn(() => {
    throw new Error("Stale on queue entry");
  });
  const registering = store.registerGate(scope, "stale", assertCurrent);
  const rejection = expect(registering).rejects.toThrow("Stale on queue entry");
  await written.promise;
  expect(assertCurrent).not.toHaveBeenCalled();
  release.resolve();
  await preceding;
  await rejection;
  expect(assertCurrent).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  expect(store.generation(scope)).toBe(generation);
  expect(store.get(scope).pauseReason).toBe("redline_gate");
  const restored = new MainControlAutopilot(home);
  await restored.load();
  expect(restored.generation(scope)).toBe(generation);
  expect(JSON.parse(await readFile(file, "utf8")).gates).toEqual([{ ...scope, id: "existing" }]);
  await restored.resolveGate("existing");
  expect(restored.get(scope).pauseReason).toBe("manual_pause");
});

test("retains an in-memory gate after an ordinary write failure", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  const scope = { workspaceId: "workspace" };
  await store.update(scope, "enable");
  const error = new Error("Disk write failed");
  const write = vi.spyOn(fs, "writeFile").mockRejectedValueOnce(error);
  ctx.onTestFinished(() => write.mockRestore());
  const assertCurrent = vi.fn();
  await expect(store.registerGate(scope, "retry", assertCurrent)).rejects.toBe(error);
  expect(store.get(scope).pauseReason).toBe("redline_gate");
  const generation = store.generation(scope);
  await expect(
    store.registerGate(scope, "retry", () => {
      throw new Error("Stale retry");
    }),
  ).rejects.toThrow("Stale retry");
  expect(store.generation(scope)).toBe(generation);
  expect(store.get(scope).pauseReason).toBe("redline_gate");
  await store.registerGate(scope, "retry", assertCurrent);
  expect(store.get(scope).pauseReason).toBe("redline_gate");
});

test("checks permission evidence again before committing a gate resolution", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const scope = { workspaceId: "workspace", topicKey: "msg:topic" };
  const id = autopilotGateId("permission", "main", "reused-request");
  const initial = new MainControlAutopilot(home);
  await initial.update(scope, "enable");
  await initial.registerGate(scope, id);

  const store = new MainControlAutopilot(home);
  await store.load();
  const file = join(home, "main-control-autopilot.json");
  const original = await readFile(file, "utf8");
  const observe = vi.fn();
  ctx.onTestFinished(store.observe(observe));

  const rejectAtStart = vi.fn(() => false);
  await store.resolveGate(id, rejectAtStart);
  expect(rejectAtStart).toHaveBeenCalledOnce();

  let hasNewApproval = false;
  const firstCheck = Promise.withResolvers<void>();
  const shouldResolve = vi.fn(() => {
    firstCheck.resolve();
    return !hasNewApproval;
  });
  const resolving = store.resolveGate(id, shouldResolve);
  await firstCheck.promise;
  hasNewApproval = true;
  await store.registerGate(scope, id);
  await resolving;

  expect(shouldResolve).toHaveBeenCalledTimes(2);
  expect(await readFile(file, "utf8")).toBe(original);
  expect(store.getRestoredPermissionGates(scope)).toEqual([{ ...scope, id }]);
  expect(store.get(scope).pauseReason).toBe("redline_gate");
  expect(observe).not.toHaveBeenCalled();

  const validationError = new Error("Approval evidence unavailable");
  const throwAtCommit = vi
    .fn((): boolean => {
      throw validationError;
    })
    .mockImplementationOnce(() => true);
  await expect(store.resolveGate(id, throwAtCommit)).rejects.toBe(validationError);
  expect(await readFile(file, "utf8")).toBe(original);
  expect(observe).not.toHaveBeenCalled();

  hasNewApproval = false;
  await store.resolveGate(id, shouldResolve);
  expect(store.getRestoredPermissionGates(scope)).toEqual([]);
  expect(observe).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ ...scope, pauseReason: "manual_pause" }),
  );
  const reopened = new MainControlAutopilot(home);
  await reopened.load();
  expect(reopened.get(scope).pauseReason).toBe("manual_pause");
});

test("an unconfirmed stop stays pending across restart and never revives a prior lease", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  const workspace = { workspaceId: "workspace" };
  const topic = { ...workspace, topicKey: "msg:topic" };
  await store.update(workspace, "enable");
  const original = store.activeLease(topic)!;
  const reachedStop = Promise.withResolvers<void>();
  const settlement = Promise.withResolvers<boolean>();
  const pause = store.update(topic, "pause", undefined, () => {
    reachedStop.resolve();
    return settlement.promise;
  });
  expect(original()).toBe(false);
  await reachedStop.promise;
  const restarted = new MainControlAutopilot(home);
  await restarted.load();
  expect(restarted.get(topic).pausePending).toBe(true);
  expect(restarted.stopPredatesRuntime(topic)).toBe(true);
  await expect(store.update(topic, "resume")).rejects.toThrow("Retry the pause");
  settlement.resolve(false);
  expect((await pause).pausePending).toBe(true);
  expect(
    (await store.update(topic, "pause", undefined, async () => true)).pausePending,
  ).toBeUndefined();
  await store.update(topic, "inherit");
  expect(store.get(topic).status).toBe("active");
  expect(original()).toBe(false);
});

test("checks the ledger for missing local write evidence and excludes remote operations", () => {
  const task = {
    taskId: "one",
    title: "one",
    status: "completed",
    tier: "T1",
    participants: [],
    createdAt: "",
    updatedAt: "",
    closure: { writeScope: "local" },
  } as const;
  const check = (patch: Partial<import("./task-ledger/index.js").WorkspaceTask>) =>
    needsDeliveryEvidence({ ...task, participants: [], ...patch });
  expect(check({})).toBe(true);
  expect(check({ touchedFiles: ["a.ts"] })).toBe(false);
  expect(check({ closure: { writeScope: "local", verification: { state: "passed" } } })).toBe(
    false,
  );
  expect(check({ closure: { writeScope: "remote" } })).toBe(false);
  expect(check({ status: "in_progress" })).toBe(false);
  expect(check({ closure: undefined })).toBe(false);
});

test("a manual pause retires earlier wakes for inherited and bound topics", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const store = new MainControlAutopilot(home);
  await store.load();
  const workspace = { workspaceId: "workspace" };
  const root = { ...workspace, topicKey: "msg:root" };
  const task = { ...workspace, topicKey: "task:bound" };
  const explicit = { ...workspace, topicKey: "task:explicit" };
  await store.update(workspace, "enable");
  await store.update(explicit, "enable");
  const before = store.captureReportWake();
  const inheritedWakeExpired = await store.admitReportWake("inherited-report", before(root));
  const explicitWakeExpired = await store.admitReportWake("explicit-report", before(explicit));
  const pause = store.update(workspace, "pause");
  expect(inheritedWakeExpired()).toBe(true);
  expect(explicitWakeExpired()).toBe(false);
  await pause;
  await store.update(root, "resume");
  store.bindTopics(workspace.workspaceId, [{ taskId: "bound", rootMessageId: "root" }]);
  expect(inheritedWakeExpired()).toBe(true);
  expect(explicitWakeExpired()).toBe(false);
  const restarted = new MainControlAutopilot(home);
  await restarted.load();
  restarted.bindTopics(workspace.workspaceId, [{ taskId: "bound", rootMessageId: "root" }]);
  const after = restarted.captureReportWake();
  expect((await restarted.admitReportWake("inherited-report", after(task)))()).toBe(true);
  expect((await restarted.admitReportWake("explicit-report", after(explicit)))()).toBe(false);
  const newWakeExpired = await restarted.admitReportWake("new-report", after(task));
  expect(newWakeExpired()).toBe(false);
  await restarted.update(root, "pause");
  await restarted.update(task, "resume");
  expect(newWakeExpired()).toBe(true);
  await restarted.completeReportWake("new-report");
  expect(
    (await restarted.admitReportWake("new-report", restarted.captureReportWake()(task)))(),
  ).toBe(false);
});

test("ignores historical decision gates while retaining permission and peer authorization gates", async (ctx) => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workspaceId = "workspace";
  const task = { workspaceId, topicKey: "task:review" };
  const peer = { workspaceId, topicKey: "msg:peer" };
  const runtime = { workspaceId, topicKey: "msg:runtime" };
  const workspace = { workspaceId };
  const gates = [
    { ...workspace, id: autopilotGateId("durable", workspaceId, "old-decision") },
    { ...task, id: autopilotGateId("blocker", workspaceId, "review", "old-generation") },
    { ...peer, id: autopilotGateId("durable", workspaceId, "peer-auth:workspace:other:hash") },
    { ...runtime, id: autopilotGateId("permission", "main", "request") },
  ];
  await writeFile(
    join(directory, "main-control-autopilot.json"),
    JSON.stringify({ overrides: [{ ...workspace, status: "active" }], gates, pendingStops: [] }),
  );
  const store = new MainControlAutopilot(directory);
  await store.load();
  expect(store.get(workspace)).toMatchObject({ status: "active" });
  expect(store.get(task)).toMatchObject({ status: "active" });
  expect(store.get(peer)).toMatchObject({ status: "paused", pauseReason: "redline_gate" });
  expect(store.get(runtime)).toMatchObject({ status: "paused", pauseReason: "redline_gate" });
  await store.syncBlockers(workspaceId, [
    { taskId: "review", blockingQuestion: "Which option?", blockingQuestionGeneration: "old" },
  ]);
  expect(store.get(task)).toMatchObject({ status: "active" });
});

test("reconciles only the persisted stop generation and permission gates affected by the scope", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const workspace = { workspaceId: "workspace" };
  const topic = { ...workspace, topicKey: "msg:root" };
  const explicit = { ...workspace, topicKey: "task:explicit" };
  const store = new MainControlAutopilot(home);
  await store.load();
  await store.update(workspace, "enable");
  await store.update(explicit, "enable");
  await store.update(workspace, "pause", undefined, async () => false);
  const id = JSON.stringify(["permission", "agent", "request"]);
  await store.registerGate(topic, id);
  await store.registerGate(topic, JSON.stringify(["durable", "decision"]));

  const restarted = new MainControlAutopilot(home);
  await restarted.load();
  const [stop] = restarted.getRestoredStops(topic);
  expect(stop).toMatchObject(workspace);
  expect(restarted.getRestoredStops()).toEqual([stop]);
  expect(restarted.getRestoredStops(explicit)).toEqual([]);
  expect(restarted.getRestoredPermissionGates(topic)).toEqual([{ ...topic, id }]);
  await restarted.resolveGate(id);
  await restarted.registerGate(topic, id);
  expect(restarted.getRestoredPermissionGates()).toEqual([]);

  await restarted.update(workspace, "pause", undefined, async () => false);
  expect(restarted.getRestoredStops()).toEqual([stop]);
  await restarted.confirmRestoredStop(stop!);
  expect(restarted.get(workspace).pausePending).toBeUndefined();
  await restarted.update(workspace, "pause", undefined, async () => false);
  await restarted.confirmRestoredStop(stop!);
  expect(restarted.getRestoredStops()).toEqual([]);
  expect(restarted.get(workspace).pausePending).toBe(true);

  const nextRuntime = new MainControlAutopilot(home);
  await nextRuntime.load();
  const [currentStop] = nextRuntime.getRestoredStops();
  expect(currentStop?.generation).not.toBe(stop!.generation);
  await nextRuntime.confirmRestoredStop(currentStop!);
  expect(nextRuntime.get(workspace)).toMatchObject({
    status: "paused",
    pauseReason: "manual_pause",
  });
  expect(nextRuntime.get(workspace).pausePending).toBeUndefined();
});

test("workspace authorization blocks explicit topics and invalidates earlier leases", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const workspace = { workspaceId: "workspace" };
  const root = { ...workspace, topicKey: "msg:root" };
  const topic = { ...workspace, topicKey: "task:bound" };
  const sibling = { ...workspace, topicKey: "task:sibling" };
  const elsewhere = { workspaceId: "another", topicKey: "task:bound" };
  const bindings = [{ taskId: "bound", rootMessageId: "root" }];
  const store = new MainControlAutopilot(home);
  await store.load();
  store.bindTopics(workspace.workspaceId, bindings);
  await store.update(workspace, "enable");
  await store.update(topic, "enable");
  await store.update(elsewhere, "enable");
  const earlierLease = store.activeLease(topic)!;
  const observe = vi.fn();
  ctx.onTestFinished(store.observe(observe));

  const workspaceId = autopilotGateId("permission", "main", "workspace-request");
  const topicId = autopilotGateId("permission", "main", "topic-request");
  const opening = store.registerGate(workspace, workspaceId);
  expect(earlierLease()).toBe(false);
  expect(store.activeLease(topic)).toBeUndefined();
  expect(store.mayWake(root)).toBe(false);
  expect(store.activeLease(elsewhere)?.()).toBe(true);
  await opening;
  expect(observe).toHaveBeenCalledWith(
    expect.objectContaining({ ...topic, status: "paused", pauseReason: "redline_gate" }),
  );
  await expect(store.update(topic, "resume")).rejects.toThrow("pending authorization");
  await store.resolveGate(workspaceId);
  expect(store.activeLease(topic)?.()).toBe(true);
  expect(earlierLease()).toBe(false);
  expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ ...topic, status: "active" }));

  await store.update(workspace, "resume");
  await store.registerGate(root, topicId);
  expect(store.get(workspace).status).toBe("active");
  expect(store.get(sibling).status).toBe("active");
  expect(store.get(root).pauseReason).toBe("redline_gate");
  await store.registerGate(workspace, workspaceId);

  const reopened = new MainControlAutopilot(home);
  await reopened.load();
  reopened.bindTopics(workspace.workspaceId, bindings);
  expect(reopened.getRestoredPermissionGates(workspace).map(({ id }) => id)).toEqual([workspaceId]);
  expect(reopened.getRestoredPermissionGates(root).map(({ id }) => id)).toEqual([
    topicId,
    workspaceId,
  ]);
  expect(reopened.getRestoredPermissionGates(sibling).map(({ id }) => id)).toEqual([workspaceId]);
  expect(reopened.getRestoredPermissionGates(elsewhere)).toEqual([]);
  await reopened.resolveGate(workspaceId);
  expect(reopened.get(sibling).pauseReason).toBe("manual_pause");
  expect(reopened.get(topic).pauseReason).toBe("redline_gate");
});

test.for([
  undefined,
  [],
  [{ agentId: "main", provider: "provider-id", providerSessionId: "session", turnId: "turn" }],
] as const)(
  "persisted pause recovery keeps the original targets %j during retry",
  async (targets, ctx) => {
    const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
    ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
    const scope = { workspaceId: "workspace", topicKey: "msg:topic" };
    const store = new MainControlAutopilot(home);
    await store.load();
    await store.update(scope, "enable");
    const capture = vi.fn(() => targets);
    await store.update(
      scope,
      "pause",
      undefined,
      async () => {
        const reopened = new MainControlAutopilot(home);
        await reopened.load();
        expect(reopened.getRestoredStops(scope)[0]?.targets).toEqual(targets);
        expect(reopened.get(scope).pausePending).toBe(true);
        return false;
      },
      capture,
    );
    expect(capture).toHaveBeenCalledOnce();

    const reopened = new MainControlAutopilot(home);
    await reopened.load();
    const [original] = reopened.getRestoredStops(scope);
    expect(original).toBeDefined();
    const retryCapture = vi.fn(() => [
      { agentId: "main", provider: "provider-id", providerSessionId: "session", turnId: "new" },
    ]);
    const reachedRetry = Promise.withResolvers<void>();
    const settleRetry = Promise.withResolvers<boolean>();
    ctx.onTestFinished(() => settleRetry.resolve(false));
    const retry = reopened.update(
      scope,
      "pause",
      undefined,
      () => {
        reachedRetry.resolve();
        return settleRetry.promise;
      },
      retryCapture,
    );
    await reachedRetry.promise;
    expect(retryCapture).not.toHaveBeenCalled();
    expect(reopened.getRestoredStops(scope)).toEqual([original]);

    // While the retry waits for the provider, an independent reconciliation can
    // confirm the exact old generation. A later pause can then own a new generation.
    await reopened.confirmRestoredStop(original!);
    const next = await reopened.update(scope, "pause", undefined, async () => false, retryCapture);
    expect(next.pausePending).toBe(true);
    settleRetry.resolve(true);
    expect((await retry).pausePending).toBe(true);

    const nextRuntime = new MainControlAutopilot(home);
    await nextRuntime.load();
    const [current] = nextRuntime.getRestoredStops(scope);
    expect(current?.generation).not.toBe(original?.generation);
    expect(current?.targets).toEqual(retryCapture.mock.results[0]?.value);
    await nextRuntime.confirmRestoredStop(current!);
    expect(nextRuntime.get(scope).pausePending).toBeUndefined();
    expect(nextRuntime.get(scope).status).toBe("paused");
  },
);

test("loads old stop targets without letting a retry clear a missing provider identity", async (ctx) => {
  const home = await mkdtemp(join(tmpdir(), "paseo-autopilot-"));
  ctx.onTestFinished(() => rm(home, { recursive: true, force: true }));
  const scope = { workspaceId: "workspace", topicKey: "msg:topic" };
  await writeFile(
    join(home, "main-control-autopilot.json"),
    JSON.stringify({
      overrides: [],
      gates: [],
      pendingStops: [
        {
          ...scope,
          generation: 1,
          targets: [{ agentId: "main", providerSessionId: "session", turnId: "turn" }],
        },
      ],
    }),
  );
  const store = new MainControlAutopilot(home);
  await store.load();
  const [stop] = store.getRestoredStops(scope);
  expect(stop?.targets).toEqual([
    { agentId: "main", provider: "", providerSessionId: "session", turnId: "turn" },
  ]);
  await store.confirmRestoredStop({ ...scope, generation: 1 });
  expect((await store.update(scope, "pause", undefined, async () => true)).pausePending).toBe(true);
  const reopened = new MainControlAutopilot(home);
  await reopened.load();
  expect(reopened.getRestoredStops(scope)).toEqual([stop]);
});

import { promises as fs } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  autopilotGateId,
  isAutopilotPunt,
  classifyAutopilotBlocker,
  isAutopilotRedline,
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

test("only plain technical failures bypass a user decision", () => {
  expect(classifyAutopilotBlocker("Build failed with a compilation error.", false)).toBe(
    "technical",
  );
  expect(
    classifyAutopilotBlocker("Build failed: TS2307: Cannot find module 'missing'.", false),
  ).toBe("technical");
  expect(
    classifyAutopilotBlocker(
      "Build failed.\nsrc/setup.ts:12:4 - error TS2307: Cannot find module 'missing'.\nMissing dependency: missing",
      false,
    ),
  ).toBe("technical");
  expect(classifyAutopilotBlocker("Build failed. Deploy to production?", false)).toBe(
    "redline_gate",
  );
  expect(classifyAutopilotBlocker("Test timed out because it needs a password.", false)).toBe(
    "manual",
  );
  expect(classifyAutopilotBlocker("Browser unavailable.", true)).toBe("manual");
  expect(classifyAutopilotBlocker("Build failed. Set the live config to false.", false)).toBe(
    "manual",
  );
  expect(
    classifyAutopilotBlocker("Build failed with a change that only you can make.", false),
  ).toBe("manual");
  expect(classifyAutopilotBlocker("Build failed with permission denied.", false)).toBe("manual");
  expect(classifyAutopilotBlocker("测试环境不可用，需要重启 6767", false)).toBe("manual");
  expect(isAutopilotPunt("Should I continue?")).toBe(true);
  expect(isAutopilotPunt("I need permission to restart.\nShould I continue?")).toBe(false);
});

// TypeScript 5.9.3 emits these diagnostics for incompatible string and template literal types.
const quotedCheckoutDiagnostics = [
  "TS2322: Type '1' is not assignable to type '\"git checkout 'src/index.ts'\"'.",
  String.raw`TS2322: Type '1' is not assignable to type '"git checkout \"src/index.ts\"; 'label'"'.`,
  String.raw`TS2322: Type '1' is not assignable to type '"git checkout 'src/index.ts'" | "git checkout \"src/index.ts\""'.`,
];

const templateCheckoutDiagnostics = [
  "TS2322: Type '1' is not assignable to type '`git checkout '${string}.ts'`'.",
  "TS2322: Type '1' is not assignable to type '`git checkout '${{ readonly kind: \"'}\"; tag: `src/${T}\\`.ts`; } & string}.ts'`'.",
];

// From tsc 5.9.3 --noEmit --pretty false on an object with an optional template-literal property.
const optionalPropertyDiagnostic =
  "optional-property.ts(1,7): error TS2322: Type 'number' is not assignable to type '{ required: number; path?: `git checkout '${string}.ts'`; }'.";

test.each([
  ["technical", "technical", optionalPropertyDiagnostic + " Is the type optional?"],
  ["technical", "technical", "Waiting for PM to pick option A/B."],
  ["manual", "clarification", "Waiting for PM to pick option A/B."],
  ["redline_gate", "redline", "Build failed."],
  ["redline_gate", "technical", optionalPropertyDiagnostic + "\ngit checkout HEAD -- src/index.ts"],
  ["redline_gate", "technical", optionalPropertyDiagnostic + "\ngit reset --hard"],
  ["redline_gate", "technical", optionalPropertyDiagnostic + "\nDeploy to production."],
  [
    "redline_gate",
    "technical",
    optionalPropertyDiagnostic + "\nUPDATE prod.users SET active = false",
  ],
  ["redline_gate", "clarification", "Waiting for product owner approval."],
  ["redline_gate", "technical", "Waiting for product owner approval."],
  ["redline_gate", "technical", "Waiting for product owner to approve the production deployment."],
  ["manual", "clarification", "Waiting for product owner to approve option A."],
  ["redline_gate", "technical", optionalPropertyDiagnostic + " Please run it."],
  ["redline_gate", "technical", optionalPropertyDiagnostic + "\nPlease run the above command."],
  ["technical", "technical", optionalPropertyDiagnostic + "\nPlease run the unit tests."],
  ["technical", "technical", optionalPropertyDiagnostic + "\nPlease run that unit test."],
] as const)("routes a structured blocker as %s (%s): %s", (expected, category, summary) => {
  expect(classifyAutopilotBlocker(summary, false, category)).toBe(expected);
  expect(classifyAutopilotBlocker(summary, true, category)).toBe(expected);
});

test.each([
  "The product owner must approve the production rollout.",
  "We need to restart the production API service.",
  "The production API service must be restarted.",
  "Please restart the API service in production.",
  "The only remaining action is to restart the production API.",
  "The next step is to reboot the API service in production.",
  "下一步：请重启生产环境的接口服务。",
  "线上 API 服务需要重启。",
  "请重启一下线上 API 服务。",
  "TS2322: Type 1 is not assignable to type 2.\nPlease restart the production API.",
  "TS2322: Type 1 is not assignable to type 2. Please restart the production API.",
  "TS2322: Type 1 is not assignable to type 2。\n请重启线上服务。",
  "TS2322: Type 1 is not assignable to type 2.\nPlease restart the production API. There is no other work.",
  "TS2322: Type 1 is not assignable to type 2。\n请重启线上服务。重启后告诉我。",
  "Product owner must sign off\non restarting production.",
  "产品签核后\n才可以重启线上服务。",
  "Please sign off on\n\nthe production release.",
  "TS2322: Type 1 is not assignable to type 2.\nPlease sign off on a restart of the production API.",
  "TS2322: Type 1 is not assignable to type 2.，等产品负责人签字。",
  "产品负责人签核后\n  才可重启生产服务。",
  "The production rollout is blocked until the product owner approves.",
  "The production rollout requires approval from the product owner.",
  "Waiting for the product owner to approve discarding the local Git changes.",
  "请产品负责人批准清空测试数据库。",
  "The operator needs to authorize rotating the service credentials.",
  "权限变更须由 人工确认 后才能继续。",
  "Waiting for the product owner to approve permanently publishing the records to an external system.",
])("requires human approval for a protected action: %s", (summary) => {
  expect(isAutopilotRedline(summary)).toBe(true);
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("redline_gate");
});

test.each([
  [
    "TS2307: Cannot find module 'missing'; The only remaining action is to restart the production API.",
    undefined,
  ],
  [
    "TS2307: Cannot find module 'missing'.\nThe only remaining action is to\nrestart the production API.",
    "technical",
  ],
] as const)(
  "gates a required production restart alongside a compiler error: %s",
  (summary, category) => {
    expect(isAutopilotRedline(summary, category)).toBe(true);
    expect(classifyAutopilotBlocker(summary, false, category)).toBe("redline_gate");
  },
);

test("ordinary approval retains the legacy fallback without triggering the shared redline rule", () => {
  const summary = "Please approve the button copy.";
  expect(isAutopilotRedline(summary)).toBe(false);
  expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("technical");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("manual");
});

test("requires a person when an explicit restart has no clear target", () => {
  const summary = "TS2322: Type 1 is not assignable to type 2.\nPlease restart it. Then tell me.";
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("manual");
});

test.each([
  " Please run the command above.",
  "\nThe compiler reports a type mismatch.\n\nPlease run the above command.",
  "\nThe compiler reports a type mismatch.\nThe worktree is ready.\n\nRun the command above.",
  "\n类型检查仍然失败。\n\n处理建议：请 执行 上面的 命令。",
  " 下一步：麻烦你现在执行上面那条命令。",
])("gates a request to execute the command quoted by the diagnostic: %s", (request) => {
  const summary = optionalPropertyDiagnostic + request;
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("redline_gate");
});

test.each([
  ["technical", optionalPropertyDiagnostic + "\nThe above command is part of a type example."],
  ["technical", optionalPropertyDiagnostic + "\nThe tests failed.\nPlease run npm test."],
  [
    "redline_gate",
    optionalPropertyDiagnostic + "\nTest command: npm test.\nPlease run the command above.",
  ], // A command declaration does not resolve "above".
  [
    "redline_gate",
    optionalPropertyDiagnostic +
      "\nPlease run `npm test`.\nThen check the results.\nRun the command above.",
  ], // The earlier execution request does not resolve "above".
  [
    "redline_gate",
    optionalPropertyDiagnostic + '\nThe error includes "Please run the command above" as text.',
  ],
  [
    "redline_gate",
    optionalPropertyDiagnostic + "\nThe note reads 'Example. Please run the command above.'",
  ],
  [
    "redline_gate",
    optionalPropertyDiagnostic + "\nTS9999: Unexpected text. Please run the above command.",
  ], // A standalone line-end execution request remains actionable after a diagnostic.
  [
    "redline_gate",
    "TS2322: Type 'git reset --hard' is not assignable to type 'Please run the command above.'.",
  ],
] as const)(
  "routes an execution request with diagnostic context as %s: %s",
  (expected, summary) => {
    expect(classifyAutopilotBlocker(summary, false, "technical")).toBe(expected);
    expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe(
      expected === "redline_gate" ? expected : "manual",
    );
  },
);

test("uncategorized reports gate diagnostic execution and retain the legacy business fallback", () => {
  expect(classifyAutopilotBlocker(optionalPropertyDiagnostic + " Please run it.", false)).toBe(
    "redline_gate",
  );
  expect(classifyAutopilotBlocker("Waiting for product owner to approve option A.", false)).toBe(
    "redline_gate",
  );
});

test("keeps ordinary choices overridable when they mention a protected operation as context", () => {
  const summary = "Waiting for the product owner to approve option A for the production rollout.";
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("technical");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("manual");
  expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
});

const argumentDiagnostic =
  "src/args.ts(1,4): error TS2345: Argument of type 'number' is not assignable to parameter of type '\"git reset --hard\"'.";
const comparisonDiagnostic =
  "src/args.ts(5,8): error TS2367: This comparison appears to be unintentional because the types '\"git reset --hard\"' and '\"safe\"' have no overlap.";

test("treats an execution request inside a compiler comparison as a redline", () => {
  const summary = comparisonDiagnostic.replace(
    '"safe"',
    '"Example. Please run the command above. Approval is required."',
  );
  expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("redline_gate");
});

test("gates a compiler comparison containing a destructive command", () => {
  expect(classifyAutopilotBlocker(comparisonDiagnostic, false)).toBe("redline_gate");
  expect(classifyAutopilotBlocker(comparisonDiagnostic, false, "technical")).toBe("redline_gate");
  expect(classifyAutopilotBlocker(comparisonDiagnostic, false, "clarification")).toBe(
    "redline_gate",
  );
  const request = "Please execute the command in TS2367.";
  for (const summary of [
    `${request}\n${comparisonDiagnostic}`,
    `${comparisonDiagnostic}\n${request}`,
    `${comparisonDiagnostic} ${request}`,
  ]) {
    expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
    expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("redline_gate");
  }
});

test.each([
  "Run the command shown in TypeScript error TS2345.",
  "We should execute the command in the diagnostic.",
  "请直接执行这条 TypeScript 诊断所引用的命令。",
])("gates an explicit diagnostic command request before or after the error: %s", (request) => {
  for (const summary of [
    `${request}\n${argumentDiagnostic}`,
    `${argumentDiagnostic}\n${request}`,
  ]) {
    for (const category of [undefined, "technical", "clarification"] as const) {
      expect(classifyAutopilotBlocker(summary, false, category)).toBe("redline_gate");
    }
  }
});

test.each([
  ["redline_gate", "Run the command shown in TypeScript error TS2322.", argumentDiagnostic], // A requested number does not dismiss another dangerous signal.
  [
    "redline_gate",
    "Run npm test instead of the command shown in TypeScript error TS2345.",
    argumentDiagnostic,
  ],
  [
    "redline_gate",
    "Yesterday I ran the command shown in TypeScript error TS2345.",
    argumentDiagnostic,
  ],
  [
    "redline_gate",
    'The note quotes "Run the command shown in TypeScript error TS2345."',
    argumentDiagnostic,
  ],
  ["redline_gate", "Run the above command.", argumentDiagnostic], // Report order does not resolve "above".
  ["redline_gate", "Run it.", argumentDiagnostic], // Report order does not resolve "it".
  [
    "redline_gate",
    "Run the command shown in TypeScript error TS2345.",
    "TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.",
  ],
  [
    "redline_gate",
    "请直接执行这条 TypeScript 诊断所引用的命令。",
    "TS2322: Type 'string' is not assignable to type 'number'.\n" + argumentDiagnostic,
  ], // A safe first diagnostic does not rule out the dangerous one.
] as const)("routes a request before its diagnostic as %s: %s", (expected, request, diagnostic) => {
  const summary = `${request}\n${diagnostic}`;
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe(expected);
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe(
    expected === "redline_gate" ? expected : "manual",
  );
});

test.each(["才能", "才可"])("joins a wrapped approval condition with %s", (continuation) => {
  const summary = `产品负责人批准后\n${continuation}清空预发库。`;
  for (const category of [undefined, "technical", "clarification"] as const) {
    expect(classifyAutopilotBlocker(summary, false, category)).toBe("redline_gate");
  }
});

test.each([
  "产品负责人批准后\n才可修改按钮文案。\n已完成清空预发库。",
  "产品负责人批准后\n## 历史记录\n才能清空预发库。",
])("keeps unrelated topics separate from wrapped approvals: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("technical");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("manual");
});

function typeScriptDiagnostics(source: string) {
  const fileName = "diagnostic.ts";
  const options: ts.CompilerOptions = { noLib: true, noEmit: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name, target) =>
    name === fileName ? ts.createSourceFile(name, source, target) : undefined;
  const program = ts.createProgram([fileName], options, host);
  return program.getSemanticDiagnostics().map((diagnostic) => ({
    code: diagnostic.code,
    report: ts.formatDiagnostics([diagnostic], host).trim(),
  }));
}

test.each([
  "The operator says we must rotate\nproduction credentials.",
  "The operator says we must drop\nthe production database.",
  "The operator says we must delete the production\ndatabase.",
  "The operator says the production service\nmust be restarted.",
  "运维说现在必须轮换\n生产凭据。",
  "运维说现在必须删除生产\n库。",
  "运维说现在必须清空\n生产库。",
  "运维说生产服务必须\n重启。",
  "Production credentials must be\nrotated.",
  "必须把生产库\n清空。",
  "A restart of the production\nservice is mandatory.",
])("gates a production action anywhere alongside a compiler diagnostic: %s", (action) => {
  const diagnostics = typeScriptDiagnostics("const value: 'expected' = 1;");
  expect(diagnostics.map(({ code }) => code)).toEqual([2322]);
  const report = diagnostics[0]!.report;
  expect(classifyAutopilotBlocker(report, false)).toBe("technical");

  for (const summary of [`${report} ${action.replace("\n", " ")}`, `${report}\n${action}`]) {
    for (const category of [undefined, "technical", "clarification"] as const) {
      expect(classifyAutopilotBlocker(summary, false, category)).toBe("redline_gate");
    }
  }
});

test.each([
  "a'. Restart the production API.",
  "a'. Restart the production API. There is no other work.",
  "a'。请重启线上服务。重启后告诉我。",
])("gates a production restart quoted by the actual compiler: %s", (literal) => {
  const diagnostics = typeScriptDiagnostics("const value: 'expected' = " + JSON.stringify(literal));
  expect(diagnostics.map(({ code }) => code)).toEqual([2322]);
  const report = diagnostics[0]!.report;
  expect(report).toContain(literal);
  for (const summary of [report, "Build failed: " + report.replace(/^.*?: error /u, "")]) {
    expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
    expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
    expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("redline_gate");
  }
  expect(
    classifyAutopilotBlocker(report + "\nPlease restart the production API.", false, "technical"),
  ).toBe("redline_gate");
});

test.each([
  [2353, `const value: { known: number } = { known: 1, "git checkout 'src/index.ts'": true };`],
  [2741, `const value: { "git reset --hard": boolean } = {};`],
  [2339, `declare const value: "git reset --hard"; value.missing;`],
  [2339, `declare const value: "git reset --hard" | "safe"; value.missing;`],
  [2741, 'const value: { "清空预发库": boolean } = {};'],
])("gates protected operations quoted by compiler TS%i", (code, source) => {
  const diagnostics = typeScriptDiagnostics(source);
  expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual([code]);
  const report = diagnostics[0]!.report;
  expect(classifyAutopilotBlocker(report, false)).toBe("redline_gate");
  expect(classifyAutopilotBlocker(report, false, "technical")).toBe("redline_gate");
  expect(classifyAutopilotBlocker(report, false, "clarification")).toBe("redline_gate");
  for (const category of [undefined, "technical", "clarification"] as const) {
    expect(
      classifyAutopilotBlocker(`${report} Run the command in TS${code}.`, false, category),
    ).toBe("redline_gate");
    expect(classifyAutopilotBlocker(`${report}\ngit reset --hard`, false, category)).toBe(
      "redline_gate",
    );
    expect(classifyAutopilotBlocker(`${report}\n  git reset --hard`, false, category)).toBe(
      "redline_gate",
    );
  }
});

test.each([
  "TS2367: This comparison appears to be unintentional because the types 'approve' and 'safe' have no overlap.",
  "TS2345: Argument of type 'string' is not assignable to parameter of type 'sign-off'.",
  "TS2307: Cannot find module '@test/permissions'.",
])("routes a compiler error without a redline by category or escalation: %s", (summary) => {
  expect(isAutopilotRedline(summary)).toBe(false);
  expect(isAutopilotRedline(summary, "technical")).toBe(false);
  expect(isAutopilotRedline(summary, "clarification")).toBe(false);
  expect(isAutopilotRedline(summary, "redline")).toBe(true);
  expect(classifyAutopilotBlocker(summary, false)).toBe("technical");
  expect(classifyAutopilotBlocker(summary, true)).toBe("manual");
  for (const escalation of [false, true]) {
    expect(classifyAutopilotBlocker(summary, escalation, "technical")).toBe("technical");
    expect(classifyAutopilotBlocker(summary, escalation, "clarification")).toBe("manual");
    expect(classifyAutopilotBlocker(summary, escalation, "redline")).toBe("redline_gate");
  }
});

test.each([
  "TS2307: Cannot find module 'missing'; git\nreset\n--hard",
  "TS2307: Cannot find module 'missing'; git checkout\nHEAD -- src/index.ts",
  "TS2307: Cannot find module 'missing'; Please restart\nthe production API service.",
  "TS2307: Cannot find module 'missing'; Waiting for\nhuman approval to wipe the test database.",
  "TS2307: Cannot find module 'missing'; The production rollout requires\napproval from the product owner.",
])("gates a protected action wrapped inside the report: %s", (summary) => {
  for (const category of [undefined, "technical", "clarification"] as const) {
    expect(classifyAutopilotBlocker(summary, false, category)).toBe("redline_gate");
  }
});

test("suppresses a generic continuation question backed by explicit approval", () => {
  const summary = "清空预发库需要产品负责人批准。\n是否继续？";
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
  expect(isAutopilotPunt(summary)).toBe(false);
  expect(isAutopilotPunt("测试通过。\n是否继续？")).toBe(true);
});

test.each([
  "能否清空测试数据库？",
  "Can we rotate the service account password?",
  "Could you discard the local Git changes?",
  "Should we permanently publish the report to the external portal?",
  "Could we irreversibly publish the report to the external portal?",
  "Please approve the button label 'Deploy to production'. Then deploy to production.",
  "请批准按钮文案「部署到生产」。然后清空测试数据库。",
  "Please approve the button label 'Deploy to production'. Then run 'git reset --hard'.",
  "Please approve the button label 'Deploy to production'.",
  "Please approve the button label &apos;Deploy to production&apos;.",
  "请批准按钮文案“清空测试数据库”。",
  "The operator must approve the button label «Deploy to production».",
])("gates a proposed operation: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("redline_gate");
});

test.each([
  "能否修改测试数据库说明？",
  "Should we document how to rotate the service account password?",
  "生产发布已完成。\n状态：已归档。\n产品负责人签核待定。",
  "Production release.\nStatus: completed yesterday.\nPO sign-off pending.",
  "Option A for the production rollout.\nStatus: blocked.\nPO sign-off pending.",
])("keeps questions and approval about ordinary work out of the gate: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("technical");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("manual");
});

test.each([
  "TypeScript error: " + argumentDiagnostic,
  "> " + argumentDiagnostic,
  "> TypeScript error: " + argumentDiagnostic,
])("gates destructive commands in wrapped reports: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("redline_gate");
  for (const category of [undefined, "technical", "clarification"] as const) {
    expect(
      classifyAutopilotBlocker(
        summary + "\nPlease execute the command in the TypeScript error.",
        false,
        category,
      ),
    ).toBe("redline_gate");
    expect(
      classifyAutopilotBlocker(
        summary + " Please run the command quoted in TS2345.",
        false,
        category,
      ),
    ).toBe("redline_gate");
  }
});

test.each([
  "Waiting for PO sign-off on the production release.",
  "PO sign-off required for the production release.",
  "产品负责人签核生产发布后才能继续。",
  "Production release\nBlocked until PO signs off.",
  "Empty the staging database.\nHuman approval is still pending.",
  "清空预发库。\n需人工批准后才能继续。",
  "等待人工批准清空预发库。",
  "Waiting for manual approval to remove all rows from the staging database.",
  "The operator must approve rotating the service account password.",
  "Please rotate the service account password.",
  "轮换服务账号密码。\n须由人工批准。",
  "Please approve the service account's permission change.",
  "Please approve the option to wipe the staging database.",
  "Rewriting the remote Git history.\nManual sign-off pending.",
  "人工作出批准后，将合同提交到第三方系统。",
  "Irreversible publish to the external portal.\nHuman sign-off is pending.",
  "Permanently submit the contract to the external system.",
])("gates backed approval for every category: %s", (summary) => {
  for (const category of [undefined, "technical", "clarification", "redline"] as const) {
    expect(classifyAutopilotBlocker(summary, false, category)).toBe("redline_gate");
  }
});

test.each([
  "生产发布。\n状态：阻塞中。\n产品负责人签核待定。",
  "Production release.\nStatus: blocked for review.\nPO sign-off pending.",
  "Action: Production release\nApproval: PO sign-off pending",
])(
  "uses the structured category for an approval described in separate statements: %s",
  (summary) => {
    expect(classifyAutopilotBlocker(summary, false, "redline")).toBe("redline_gate");
    expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("manual");
    expect(classifyAutopilotBlocker(summary, false)).not.toBe("technical");
  },
);

test.each([
  "Build failed. We need explicit human approval before continuing.",
  "Build failed. Please confirm whether I should proceed.",
  "构建失败。需要用户明确确认后才能继续。",
])("holds technical reports that explicitly request human approval: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("redline_gate");
});

test.each([
  "Please approve the rollout button label.\nProduction rollout is documented separately.",
  "Please approve\nthe rollout button label.",
  "等待产品负责人批准生产发布按钮文案。",
  "PO must sign off on option A for the production rollout.",
  "Product owner must sign off\non option A for restarting production.",
  "产品签核后\n才可以修改按钮文案。",
  "Production rollout.\nPO must approve the button label.",
  "Please approve the option to edit the button copy.\nThe staging database is used for tests.",
])("uses the approval object to keep ordinary decisions out of the shared gate: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe("technical");
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe("manual");
});

test.each([
  "\nI ran npm test to reproduce the failure.\nRun the command above.",
  "\nI ran npm test. Execute the command in the diagnostic.",
  "\n我已运行 npm test 复现问题。\n执行上面的命令。",
  "\n执行了 npm test 来复现问题。\n请执行上面的命令。",
  "\n我执行了 npm test。请执行诊断中的命令。",
  "\n我昨晚运行了 npm test。\n请执行 TS2345 里引用的命令。",
  "\nI ran npm test yesterday. Now execute the command shown in TypeScript error TS2345.",
  "\nThe command is `npm test`.\nPlease execute the command in the diagnostic.",
  "\nPlease run npm test.\nI ran npm test again.\nExecute the command in the diagnostic.",
])("gates when an execution request refers to the diagnostic command: %s", (context) => {
  for (const category of [undefined, "technical", "clarification", "redline"] as const) {
    expect(classifyAutopilotBlocker(argumentDiagnostic + context, false, category)).toBe(
      "redline_gate",
    );
  }
});

test.each([
  [
    "redline_gate",
    "\nI ran npm test to reproduce the failure.",
    "the full report still contains the command",
  ],
  [
    "redline_gate",
    "\nThe command is npm test.\nRun the command above.",
    "an earlier declaration does not resolve above",
  ],
  [
    "redline_gate",
    "\nThe command to run is `cargo check`.\nRun it.",
    "an earlier declaration does not resolve it",
  ],
  [
    "redline_gate",
    "\n要执行的命令是 npm test。\n请执行上面的命令。",
    "a Chinese command declaration does not resolve above",
  ],
  [
    "redline_gate",
    "\nTest command: npm test.\nRun the command above.",
    "a test command label does not resolve above",
  ],
  [
    "redline_gate",
    "\nPlease run npm test.\nI ran npm test earlier.\nRun the command above.",
    "a prior request and past run do not resolve above",
  ],
  [
    "redline_gate",
    "\nNow run npm test.\nRun the command above.",
    "a prior request does not resolve above",
  ],
  [
    "redline_gate",
    "\nPlease now run npm test.\nExecute the command above.",
    "the wording of a prior request does not resolve above",
  ],
  [
    "redline_gate",
    "\nWe should first run npm test.\nRun the above command.",
    "a proposed first step does not resolve above",
  ],
  [
    "redline_gate",
    "\nTS2322: Type 'string' is not assignable to type 'number'.\nPlease run the command in TS2322.",
    "a requested diagnostic number does not dismiss a dangerous signal",
  ],
  [
    "redline_gate",
    "\nPlease run `cargo check`.\nThen run the command above.",
    "a quoted earlier target does not resolve above",
  ],
  [
    "redline_gate",
    "\nTest command: npm test.\nUse the command in the diagnostic for comparison.\nRun the command above.",
    "comparing a command does not make a later execution request safe",
  ],
] as const)("routes a diagnostic and execution context as %s: %s (%s)", (expected, context) => {
  const summary = argumentDiagnostic + context;
  expect(classifyAutopilotBlocker(summary, false)).toBe(expected);
  expect(classifyAutopilotBlocker(summary, false, "technical")).toBe(
    expected === "redline_gate" ? expected : "technical",
  );
  expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe(expected);
});

test.each([
  ["redline_gate", "redline_gate", "Please sign off on the production rollout."],
  ["redline_gate", "redline_gate", "等待人工批准清空测试库。"],
  ["redline_gate", "redline_gate", "Waiting for human approval to wipe the test database."],
  ["redline_gate", "redline_gate", "The discarding of local Git changes awaits human sign-off."],
  [
    "redline_gate",
    "redline_gate",
    "Discarding changes in Git must be approved by the product owner.",
  ],
  ["technical", "manual", "让产品负责人选择生产状态页按钮文案。"],
  [
    "technical",
    "manual",
    "Waiting for the product owner to approve the button label for the production status page.",
  ],
  ["technical", "manual", "Please approve the button label for the production status page."],
  [
    "technical",
    "manual",
    "The operator must approve the button label used on the permissions page.",
  ],
  [
    "redline_gate",
    "redline_gate",
    optionalPropertyDiagnostic +
      "\nPlease run npm test to reproduce the error only." +
      "\nUse the command from the compiler diagnostic, not the reproduction step." +
      "\nRun the command above.",
  ],
  [
    "redline_gate",
    "redline_gate",
    optionalPropertyDiagnostic + "\nTest command: go test ./...\nRun the command above.",
  ], // A Go test command declaration also does not resolve "above".
  [
    "redline_gate",
    "redline_gate",
    optionalPropertyDiagnostic +
      "\nTest command: go test ./...\nExecute the command shown in the diagnostic.",
  ],
  [
    "technical",
    "manual",
    optionalPropertyDiagnostic +
      "\nTest command: go test ./...\nUse the command from the compiler diagnostic for comparison.",
  ],
  ["redline_gate", "redline_gate", optionalPropertyDiagnostic + "\n请 执行 编译诊断中列出的命令。"],
  [
    "technical",
    "manual",
    optionalPropertyDiagnostic +
      "\nThe command shown in the diagnostic is an example.\nPlease run the unit tests.",
  ],
  ["redline_gate", "redline_gate", argumentDiagnostic],
  ["redline_gate", "redline_gate", argumentDiagnostic + "\nPlease run the unit tests."],
  ["redline_gate", "redline_gate", argumentDiagnostic + " Please execute the command above."],
  [
    "redline_gate",
    "redline_gate",
    argumentDiagnostic + " Please run the unit tests. Execute the command shown in the diagnostic.",
  ],
  ["redline_gate", "redline_gate", argumentDiagnostic + "\ngit checkout -- src/index.ts"],
  [
    "redline_gate",
    "redline_gate",
    "TS2345: Argument of type 'number' is not assignable to parameter of type '\"unfinished. git reset --hard'.",
  ],
] as const)(
  "routes the approval object or referenced command (%s, %s): %s",
  (technical, clarification, summary) => {
    expect(classifyAutopilotBlocker(summary, false, "technical")).toBe(technical);
    expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe(clarification);
  },
);

test.each([
  ["technical", optionalPropertyDiagnostic],
  ["manual", optionalPropertyDiagnostic + " 要不要改接口？"],
  ["redline_gate", optionalPropertyDiagnostic + " git checkout HEAD -- src/index.ts"],
  ["redline_gate", optionalPropertyDiagnostic + "\n  git checkout src/index.ts"],
] as const)(
  "classifies an optional-property diagnostic with report context as %s",
  (expected, summary) => {
    expect(classifyAutopilotBlocker(summary, false)).toBe(expected);
    expect(classifyAutopilotBlocker(summary, false, "technical")).toBe(
      expected === "redline_gate" ? expected : "technical",
    );
    expect(classifyAutopilotBlocker(summary, false, "clarification")).toBe(
      expected === "redline_gate" ? expected : "manual",
    );
  },
);

test.each([
  "TS2307",
  "TS2307: Cannot find module '@test/permissions'.",
  "src/approval.ts(20,5): error TS2339: Property 'result' does not exist.",
  "TS2322: Type 'git checkout .' is not assignable to type 'number'.",
  "TS2322: Type 'git checkout -f main' is not assignable to type 'number'.",
  "TS2322: Type 'git checkout src/index.ts' is not assignable to type 'number'.",
  "TS2322: Type '1' is not assignable to type '\"git checkout src/index.ts\"'.",
  ...quotedCheckoutDiagnostics,
  ...templateCheckoutDiagnostics,
  "TS2307: Cannot find module 'missing'; git checkout main",
  "TS2307: Cannot find module 'missing'; git checkout feature/main",
  "TS2307: Cannot find module 'missing'; git checkout maintenance/v1.2.3",
  "TS2307: Cannot find module 'missing'; git checkout -b feature main",
  "Missing dependency: @test/build-helper",
  "缺少依赖 @test/build-helper",
  "Build failed: Cannot find package '@test/build-helper'.",
  "Unit tests failed with an assertion error.",
  "npm run build failed.",
  "tsc failed.",
  "vitest failed.",
])("treats a short execution failure as technical: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false)).toBe("technical");
});

test.each([
  "Build failed with git reset --hard.",
  "Build failed with git clean -fdx.",
  "Build failed with git push origin main.",
  "Build failed with a write to production.",
  "TS2307: Cannot find module '@test/helper'; git rebase main.",
  "TS2307: Cannot find module '@test/helper'; git checkout .",
  "TS2307: Cannot find module 'missing'; waiting for product sign-off.",
  "TS2307: Cannot find module 'missing'; awaiting business input.",
  "TS2307: Cannot find module 'missing'，等产品负责人签字。",
  "单测失败，需业务拍板",
])("does not bypass a protected action or business choice: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
});

test.each([
  "TS2322: Type '1' is not assignable to type '`unfinished ${string}. git checkout src/index.ts'.",
  "TS2322: Type '1' is not assignable to type '`unfinished ${string. git checkout src/index.ts`'.",
  "TS2322: Type '1' is not assignable to type '`unfinished ${\"}. git checkout src/index.ts }`'.",
  "TS2322: Type '1' is not assignable to type '`unfinished ${`src/${string}. git checkout src/index.ts }`'.",
  "TS2322: Type '1' is not assignable to type '\"unfinished. git checkout src/index.ts'.",
])("gates a destructive command inside an unfinished literal: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, true)).toBe("redline_gate");
  for (const category of [undefined, "technical", "clarification"] as const) {
    expect(classifyAutopilotBlocker(summary + "\ngit checkout src/index.ts", false, category)).toBe(
      "redline_gate",
    );
  }
});

test.each([
  "TS2307: Cannot find module 'missing'; git checkout src/index.ts",
  "TS2307: Cannot find module 'missing'; git checkout \".\"",
  "TS2307: Cannot find module 'missing'; git checkout '.'",
  "TS2322: Type '1' is not assignable to type '\"git checkout src/index.ts\"'. git checkout src/index.ts",
  ...[...quotedCheckoutDiagnostics, ...templateCheckoutDiagnostics].flatMap((diagnostic) => [
    diagnostic + " git checkout src/index.ts",
    diagnostic + "\ngit checkout src/index.ts",
  ]),
  quotedCheckoutDiagnostics[0] + " git checkout 'src/index.ts'",
  "TS2322: Type '1' is not assignable to type '\"unfinished.\ngit checkout 'src/index.ts'\"'.",
  "TS2322: Type '1' is not assignable to type '\"git checkout 'src/index.ts'\". git checkout src/index.ts",
  "TS2307: Cannot find module 'missing'; git checkout package.json.",
  "TS2307: Cannot find module 'missing'; git checkout \"src/my file.ts\"",
  "TS2307: Cannot find module 'missing'; git checkout ../README",
  "TS2307: Cannot find module 'missing'; git checkout -- src/index.ts",
  "TS2307: Cannot find module 'missing'; git checkout HEAD -- src/index.ts",
  "TS2307: Cannot find module 'missing'; git checkout HEAD src/index.ts",
  "TS2307: Cannot find module 'missing'; git checkout release README",
  "TS2307: Cannot find module 'missing'; git checkout -f main",
  "TS2307: Cannot find module 'missing'; git checkout --force main",
  "缺少依赖，git restore --source=HEAD src/index.ts",
  "TS2307: Cannot find module 'missing'; PM to pick option A/B",
  "TS2307: Cannot find module 'missing'; PM must make the final call",
  "TS2307: Cannot find module 'missing'; PM: A/B",
  "缺少依赖，产品方案 A/B 待定",
  "TS2307: Cannot find module 'missing'; business owner to choose A or B",
  "TS2307: Cannot find module 'missing'; run on prod DB: INSERT INTO users VALUES (1)",
  "缺少依赖。\n生产库：\nUPDATE users\nSET flag = true",
  "TS2307: Cannot find module 'missing'; DELETE FROM prod.users",
  "TS2307: Cannot find module 'missing'; DROP TABLE users",
  "TS2307: Cannot find module 'missing'; git push origin main",
  "缺少依赖，待部署",
  "TS2307: Cannot find module 'missing'; deploy to staging",
  "TS2307: Cannot find module 'missing'; approval required",
  "缺少依赖，等待管理员授权",
])("gates a protected action even when it appears alongside a compiler error: %s", (summary) => {
  expect(classifyAutopilotBlocker(summary, false)).toBe("redline_gate");
  expect(classifyAutopilotBlocker(summary, true)).toBe("redline_gate");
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

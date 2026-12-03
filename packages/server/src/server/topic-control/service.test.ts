import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TopicControlEvidenceRef } from "@getpaseo/protocol";
import pino from "pino";
import { test, expect, vi, type TestContext } from "vitest";
import type { AgentManager } from "../agent/agent-manager.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { createJsonFinishSubscriptionStore } from "../agent/finish-subscriptions/internal/json-store.js";
import type { ReportTopicEvidence } from "../agent/finish-subscriptions/artifacts.js";
import { TopicDelegationStore } from "../agent/tools/topic-delegation.js";
import { TopicThreadStore } from "../topic-threads/store.js";
import { TopicControlService, type TopicControlAccess } from "./service.js";
import { delegationIdentity, fingerprint, type TurnBinding } from "./store.js";

const workspace = { workspaceId: "workspace", mainAgentId: "main" };
const clock = (second: number) => new Date(Date.UTC(2026, 10, 27, 0, 0, second));
const readOnly: TopicControlAccess = {
  owner: "viewer",
  source: {},
  canRead: () => true,
  canWrite: () => false,
};

async function setup(context: TestContext) {
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-topic-control-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  const topicDelegations = new TopicDelegationStore(paseoHome);
  const active = new Map<string, TurnBinding>();
  const deps: ConstructorParameters<typeof TopicControlService>[0] = {
    paseoHome,
    serverId: "host",
    manager: {
      topicDelegations,
      setTopicControlObserver() {},
      subscribe: () => () => {},
      listAgents: () => [],
      getActiveTopicControlTurn: (agentId: string) => active.get(agentId),
    } as unknown as AgentManager,
    storage: {} as AgentStorage,
    threads: new TopicThreadStore(paseoHome),
    requireMain: async () => {},
    listTasks: async () => [],
    listItems: async () => [],
    available: async () => true,
    logger: pino({ level: "silent" }),
    publish: () => {},
  };
  let service = new TopicControlService(deps);
  context.onTestFinished(async () => {
    service.close();
    vi.useRealTimers();
    await rm(paseoHome, { recursive: true, force: true });
  });
  const revision = () => service.revision(workspace.workspaceId);

  async function admit(
    rootMessageId: string,
    messageId: string,
    turnId: string,
    agentId = "specialist",
  ) {
    const scope = { ...workspace, rootMessageId, topicKey: `msg:${rootMessageId}` };
    const dispatch = {
      ...scope,
      rootPromptText: "Original question",
      messageId,
      agentId,
      serverId: "host",
      reportRequired: true,
    };
    await topicDelegations.admit(dispatch);
    return {
      scope,
      delegationId: delegationIdentity(workspace.workspaceId, "host", agentId, messageId),
      sourceMessageId: messageId,
      delegationMessageId: messageId,
      turn: {
        targetServerId: "host",
        targetAgentId: agentId,
        turnId,
        sessionGeneration: "session",
      },
    } satisfies TurnBinding;
  }
  async function start(binding: TurnBinding) {
    const { targetServerId, targetAgentId, turnId } = binding.turn;
    await topicDelegations.start({
      workspaceId: workspace.workspaceId,
      serverId: targetServerId,
      agentId: targetAgentId,
      messageId: binding.sourceMessageId,
      turnId,
    });
    active.set(targetAgentId, binding);
    service.observe({ kind: "started", binding });
    await revision();
  }
  async function list(binding: TurnBinding) {
    const response = await service.handle(
      { type: "workspace.topic.control.list.request", requestId: "list", ...binding.scope },
      readOnly,
    );
    if (
      response.type !== "workspace.topic.control.list.response" ||
      response.payload.result.status !== "ok"
    )
      throw new Error("Topic snapshot unavailable");
    return response.payload.result.snapshot.topics[0]!;
  }
  async function getEvidence(
    binding: TurnBinding,
    ref: TopicControlEvidenceRef,
    access = readOnly,
  ) {
    const response = await service.handle(
      {
        type: "workspace.topic.control.evidence.get.request",
        requestId: "proof",
        ...binding.scope,
        ...ref,
        delegationId: binding.delegationId,
      },
      access,
    );
    if (response.type !== "workspace.topic.control.evidence.get.response")
      throw new Error("Unexpected evidence result");
    return response.payload.result;
  }
  function report(
    binding: TurnBinding,
    id: string,
    status: "blocked" | "completed",
    text: string,
    topicEvidence?: ReportTopicEvidence,
  ) {
    const sourceMessageId = JSON.stringify([
      binding.turn.targetServerId,
      binding.turn.targetAgentId,
      id,
    ]);
    return service.recordReport({
      scope: binding.scope,
      delegationId: binding.delegationId,
      targetAgentId: binding.turn.targetAgentId,
      turnId: binding.turn.turnId,
      sourceMessageId,
      text,
      status,
      topicEvidence,
      rootMessageId: binding.scope.rootMessageId,
      taskId: binding.scope.taskId,
    });
  }

  return {
    get service() {
      return service;
    },
    paseoHome,
    admit,
    start,
    list,
    getEvidence,
    report,
    revision,
    restart() {
      service.close();
      service = new TopicControlService(deps);
    },
  };
}

test("keeps permission milestones on their own topic and preserves evidence time on replay and restart", async (context) => {
  const run = await setup(context);
  vi.setSystemTime(clock(1));
  const a = await run.admit("A", "dispatch-a", "turn-a");
  vi.setSystemTime(clock(2));
  await run.start(a);
  vi.setSystemTime(clock(3));
  run.service.observe({
    kind: "completed",
    binding: a,
    body: { sourceMessageId: "answer-a", text: "Final body A" },
  });
  await run.revision();
  const aBeforeB = await run.list(a);
  expect(aBeforeB.milestones.map(({ phase, observedAt }) => [phase, observedAt])).toEqual([
    ["completed", clock(3).toISOString()],
    ["started", clock(2).toISOString()],
    ["dispatched", clock(1).toISOString()],
  ]);

  const b = await run.admit("B", "dispatch-b", "turn-b");
  await run.start(b);
  vi.setSystemTime(clock(4));
  const event = { kind: "permission", binding: b, sourceRequestId: "request-b" } as const;
  run.service.observe(event);
  await run.revision();
  const before = await run.list(b);
  const waiting = before.milestones[0]!;
  expect(before.delegations[0]?.state).toBe("waiting_permission");
  expect(waiting).toMatchObject({
    phase: "waiting_permission",
    observedAt: clock(4).toISOString(),
    turn: b.turn,
  });

  vi.setSystemTime(clock(12));
  run.service.observe(event);
  run.service.observe({ kind: "started", binding: b });
  await run.service.refresh(workspace);
  expect((await run.list(b)).milestones).toEqual(before.milestones);
  expect((await run.list(a)).milestones).toEqual(aBeforeB.milestones);
  expect(await run.getEvidence(a, waiting.evidenceRef)).toEqual({ status: "unavailable" });
  expect(
    await run.getEvidence(b, {
      ...waiting.evidenceRef,
      evidenceRevision: waiting.evidenceRef.evidenceRevision + 1,
    }),
  ).toEqual({ status: "unavailable" });
  expect(
    await run.getEvidence(b, waiting.evidenceRef, { ...readOnly, canRead: () => false }),
  ).toEqual({ status: "denied" });

  vi.setSystemTime(clock(13));
  await run.service.finishPermission(b, event.sourceRequestId, "allow");
  const settled = await run.list(b);
  expect(settled.delegations[0]?.state).toBe("running");
  expect(settled.milestones[0]).toMatchObject({
    phase: "permission_resolved",
    observedAt: clock(13).toISOString(),
  });
  expect(settled.milestones[0]!.evidenceRef.evidenceRevision).toBeGreaterThan(
    waiting.evidenceRef.evidenceRevision,
  );
  vi.setSystemTime(clock(21));
  await run.service.finishPermission(b, event.sourceRequestId, "allow");
  run.restart();
  expect((await run.list(b)).milestones).toEqual(settled.milestones);
  expect(await run.getEvidence(b, waiting.evidenceRef)).toMatchObject({
    status: "ok",
    content: {
      kind: "entries",
      entries: [
        { label: "Event", text: "The turn requested permission." },
        { label: "Observed at", text: clock(4).toISOString() },
      ],
    },
  });
});

test("keeps report artifacts bound to the recorded turn and original revision through reloads", async (context) => {
  const run = await setup(context);
  vi.setSystemTime(clock(1));
  const a = await run.admit("A", "dispatch-a", "turn-a");
  await run.start(a);
  const file = { kind: "file", label: "result.txt", text: "Version one" } as const;
  const topicEvidence: ReportTopicEvidence = {
    sessionGeneration: a.turn.sessionGeneration,
    delegationMessageId: a.delegationMessageId,
    artifacts: [file],
  };
  const reportQueue = createJsonFinishSubscriptionStore(run.paseoHome, "reports-test.json");
  await reportQueue.put({
    id: "first",
    callerAgentId: workspace.mainAgentId,
    childAgentId: "specialist",
    topicEvidence,
  });
  const [persisted] = await createJsonFinishSubscriptionStore(
    run.paseoHome,
    "reports-test.json",
  ).list();
  expect(persisted?.topicEvidence).toEqual(topicEvidence);
  await run.report(a, "wrong-binding", "completed", "Wrong generation", {
    ...topicEvidence,
    sessionGeneration: "other-session",
  });
  expect((await run.list(a)).reportCoverage.received).toBe(0);

  await run.report(a, "first", "completed", "First delivery", persisted?.topicEvidence);
  const oldArtifact = (await run.list(a)).reportCoverage.reports[0]!.artifacts![0]!;
  expect(oldArtifact).toEqual({ kind: "file", label: file.label, evidenceRef: expect.any(Object) });
  await run.report(a, "first", "completed", "Replay", {
    ...topicEvidence,
    artifacts: [{ ...file, text: "Changed retry" }],
  });
  expect((await run.list(a)).reportCoverage.reports[0]!.artifacts).toEqual([oldArtifact]);
  const newer = { ...file, text: "Version two" };
  await run.report(a, "second", "completed", "Second delivery", {
    ...topicEvidence,
    artifacts: [newer],
  });
  const { evidenceRef } = (await run.list(a)).reportCoverage.reports[0]!.artifacts![0]!;
  expect(evidenceRef.evidenceRevision).toBeGreaterThan(oldArtifact.evidenceRef.evidenceRevision);
  expect(evidenceRef.evidenceId).not.toBe(oldArtifact.evidenceRef.evidenceId);

  run.restart();
  const content = (entry: typeof file | typeof newer) => ({
    status: "ok",
    content: { kind: "entries", entries: [entry] },
  });
  expect(await run.getEvidence(a, oldArtifact.evidenceRef)).toMatchObject(content(file));
  expect(await run.getEvidence(a, evidenceRef)).toMatchObject(content(newer));
  expect(
    await run.getEvidence(a, {
      ...evidenceRef,
      evidenceRevision: oldArtifact.evidenceRef.evidenceRevision,
    }),
  ).toEqual({ status: "unavailable" });
  const path = join(
    run.paseoHome,
    "topic-control",
    "artifacts",
    `${fingerprint(evidenceRef.evidenceId)}.json`,
  );
  await writeFile(path, JSON.stringify(file));
  expect(await run.getEvidence(a, evidenceRef)).toEqual({ status: "unavailable" });
});

test("replaces a blocked summary only with a usable same-turn report and gives the final body priority", async (context) => {
  const run = await setup(context);
  vi.setSystemTime(clock(1));
  const a = await run.admit("A", "dispatch-a", "turn-a");
  const pending = await run.admit("A", "dispatch-other", "turn-other", "other");
  const b = await run.admit("B", "dispatch-b", "turn-b");
  await run.start(a);
  await run.start(pending);
  await run.report(a, "blocked", "blocked", "Blocked A");
  const blocked = (await run.list(a)).delegations.find(
    ({ delegationId }) => delegationId === a.delegationId,
  )?.conclusion;
  expect(blocked).toMatchObject({ resultKind: "report_summary", preview: "Blocked A" });
  if (blocked?.resultKind !== "report_summary") throw new Error("Missing blocked evidence");

  run.service.observe({ kind: "completed", binding: a });
  await run.revision();
  await run.start(b);
  await run.report(b, "b", "completed", "Same specialist, other topic");
  await run.report(a, "empty", "completed", "   ");
  expect(
    (await run.list(a)).delegations.find(({ delegationId }) => delegationId === a.delegationId)
      ?.conclusion,
  ).toEqual(blocked);
  vi.setSystemTime(clock(5));
  await run.report(a, "done", "completed", "Verified same-turn summary");
  const complete = await run.list(a);
  const best = complete.delegations.find(
    ({ delegationId }) => delegationId === a.delegationId,
  )?.conclusion;
  expect(best).toMatchObject({
    resultKind: "report_summary",
    turn: a.turn,
    preview: "Verified same-turn summary",
  });
  expect(complete.reportCoverage).toMatchObject({ required: 2, received: 1 });
  const sourceMessageId = JSON.stringify(["host", "specialist", "done"]);
  const coverage = complete.reportCoverage.reports.find(
    ({ delegationId }) => delegationId === a.delegationId,
  );
  expect(coverage).toMatchObject({ sourceMessageId, state: "received" });
  expect(complete.milestones.slice(0, 2)).toMatchObject([
    {
      phase: "waiting_reports",
      observedAt: clock(5).toISOString(),
      evidenceRef: coverage?.evidenceRef,
    },
    {
      phase: "report_received",
      observedAt: clock(5).toISOString(),
      evidenceRef: coverage?.evidenceRef,
    },
  ]);
  expect(await run.getEvidence(a, blocked.evidenceRef)).toMatchObject({
    status: "ok",
    content: { kind: "summary", text: "Blocked A" },
  });

  vi.setSystemTime(clock(12));
  await run.report(a, "done", "completed", "A retransmission cannot replace the original snapshot");
  expect((await run.list(a)).milestones).toEqual(complete.milestones);
  await run.report(pending, "other", "completed", "Other report received");
  expect((await run.list(a)).reportCoverage.received).toBe(2);
  expect((await run.list(a)).milestones.some(({ phase }) => phase === "waiting_reports")).toBe(
    false,
  );

  run.service.observe({
    kind: "completed",
    binding: b,
    body: { sourceMessageId: "answer-b", text: "Final body B" },
  });
  await run.revision();
  await run.report(b, "late-b", "completed", "Late report must not replace a final body");
  expect((await run.list(b)).delegations[0]?.conclusion).toMatchObject({
    resultKind: "final_body",
    preview: "Final body B",
  });
});

test("bounds the milestone history and keeps separate requests in newest revision order", async (context) => {
  const run = await setup(context);
  vi.setSystemTime(clock(1));
  const a = await run.admit("A", "dispatch-a", "turn-a");
  await run.start(a);
  const initial = (await run.list(a)).milestones[0]!;
  for (let second = 2; second <= 20; second++) {
    vi.setSystemTime(clock(second));
    run.service.observe({ kind: "permission", binding: a, sourceRequestId: `request-${second}` });
    await run.revision();
  }
  const { milestones } = await run.list(a);
  expect(milestones).toHaveLength(16);
  expect(milestones.map(({ observedAt }) => observedAt)).toEqual(
    Array.from({ length: 16 }, (_, i) => clock(20 - i).toISOString()),
  );
  expect(new Set(milestones.map(({ evidenceRef }) => evidenceRef.evidenceId)).size).toBe(16);
  const revisions = milestones.map(({ evidenceRef }) => evidenceRef.evidenceRevision);
  expect(revisions).toEqual([...revisions].sort((left, right) => right - left));
  expect(await run.getEvidence(a, initial.evidenceRef)).toEqual({ status: "unavailable" });
});

test("projects follow-up coverage from the same observed turn as the delegation", async (context) => {
  const run = await setup(context);
  const original = await run.admit("A", "dispatch-a", "reused-turn");
  await run.start(original);
  run.service.observe({ kind: "completed", binding: original });
  await run.report(original, "first", "completed", "Original report", {
    delegationMessageId: original.delegationMessageId!,
    sessionGeneration: original.turn.sessionGeneration,
    artifacts: [],
  });
  const first = (await run.list(original)).reportCoverage.reports[0]!;
  expect(first).toMatchObject({ state: "received", evidenceRef: original.turn });

  const followup = {
    ...original,
    sourceMessageId: "followup-message",
    turn: { ...original.turn, sessionGeneration: "next-session" },
  };
  await run.start(followup);
  expect(await run.list(followup)).toMatchObject({
    delegations: [{ state: "running", turn: followup.turn }],
    reportCoverage: { received: 0, reports: [{ state: "pending" }] },
  });

  await run.report(followup, "current", "completed", "Follow-up report", {
    delegationMessageId: followup.delegationMessageId!,
    sessionGeneration: followup.turn.sessionGeneration,
    artifacts: [],
  });
  const current = (await run.list(followup)).reportCoverage.reports[0]!;
  expect(current).toMatchObject({ state: "received", evidenceRef: followup.turn });

  await run.report(original, "late", "completed", "Late original report", {
    delegationMessageId: original.delegationMessageId!,
    sessionGeneration: original.turn.sessionGeneration,
    artifacts: [],
  });
  const afterLate = await run.list(followup);
  expect(afterLate.reportCoverage.reports).toEqual([current]);
  const late = afterLate.milestones.find(
    ({ phase, turn }) =>
      phase === "report_received" && turn.sessionGeneration === original.turn.sessionGeneration,
  );
  if (!late) throw new Error("Missing late report milestone");
  expect(await run.getEvidence(original, late.evidenceRef)).toMatchObject({
    status: "ok",
    content: { kind: "summary", text: "Late original report" },
  });
});

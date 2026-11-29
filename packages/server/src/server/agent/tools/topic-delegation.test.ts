import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { TopicDelegationStore, mergeTopicDelegationAnchors } from "./topic-delegation.js";

test("an early explicit report survives turn acknowledgement and store reconstruction", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-topic-dispatch-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const scope = { workspaceId: "workspace", mainAgentId: "main" };
  const first = {
    ...scope,
    messageId: "dispatch",
    rootMessageId: "first",
    rootPromptText: "First",
    serverId: "local",
    agentId: "resident",
  };
  const mainTurn = {
    targetServerId: "local",
    targetAgentId: "main",
    sessionGeneration: "generation-a",
    turnId: "main-a",
  };
  const second = { ...first, rootMessageId: "second", rootPromptText: "Second", serverId: "other" };
  const store = new TopicDelegationStore(home);
  await store.admit({ ...first, mainTurn, deliveryIntent: "silent" });
  await store.admit(second);
  await store.submitting(first);
  await store.associateRun(first, "pending-turn");
  expect(await store.forReport({ ...first, turnId: "pending-turn" })).toMatchObject(first);
  expect(await store.forReport({ ...second, turnId: "pending-turn" })).toBeUndefined();
  await store.recordReport({ ...first, turnId: "pending-turn" }, "report", "completed");
  await store.start({ ...first, turnId: "accepted-turn" });
  await store.markProviderReport({ ...first, turnId: "pending-turn" }, "report");
  await store.markProviderReport({ ...first, turnId: "accepted-turn" }, "report");
  await store.finish({ ...first, turnId: "accepted-turn" }, "ended");
  await store.start({ ...second, turnId: "accepted-turn" });
  const restarted = new TopicDelegationStore(home);
  expect(await restarted.forReport({ ...first, turnId: "accepted-turn" })).toMatchObject({
    messageId: first.messageId,
    deliveryIntent: "silent",
    reportIds: ["report"],
    providerReportIds: ["report"],
  });
  expect(await restarted.specialistDeliveryOrigins(scope)).toEqual([
    {
      mainTurn,
      turnId: "accepted-turn",
      rootMessageId: "first",
      messageId: "dispatch",
      agentId: "resident",
      serverId: "local",
    },
  ]);
  expect(await restarted.anchors(scope)).toMatchObject([
    {
      topicKey: "msg:first",
      delegations: [{ status: "completed", reportIds: ["report"], turnId: "accepted-turn" }],
    },
    { topicKey: "msg:second", delegations: [{ status: "interrupted", serverId: "other" }] },
  ]);
  const reusedTurn = { ...first, messageId: "later-dispatch", turnId: "accepted-turn" };
  await restarted.admit(reusedTurn);
  await restarted.start(reusedTurn);
  const reportTurn = {
    ...scope,
    serverId: first.serverId,
    agentId: first.agentId,
    turnId: reusedTurn.turnId,
  };
  expect(await restarted.forReport(reportTurn)).toBeUndefined();
  expect(await restarted.forReport({ ...reportTurn, reportId: "report" })).toMatchObject({
    messageId: first.messageId,
    deliveryIntent: "silent",
  });
});

test("sibling tasks keep their exact dispatches and leave an ambiguous first-message dispatch unassigned", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-topic-task-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const scope = { workspaceId: "workspace", mainAgentId: "main" };
  const common = {
    ...scope,
    rootMessageId: "root",
    rootPromptText: "Review two files",
    serverId: "local",
    agentId: "resident",
  };
  const store = new TopicDelegationStore(home);
  await store.admit({ ...common, messageId: "first", taskId: "task-a" });
  await store.admit({ ...common, messageId: "second", taskId: "task-b" });
  await store.admit({ ...common, messageId: "unbound" });
  const summaries = await store.anchors(scope);
  const taskAnchors = summaries
    .filter(({ taskId }) => taskId)
    .map((anchor) => Object.assign({}, anchor, { delegations: undefined }));
  expect(mergeTopicDelegationAnchors(taskAnchors, summaries)).toMatchObject([
    { taskId: "task-a", delegations: [{ messageId: "first" }] },
    { taskId: "task-b", delegations: [{ messageId: "second" }] },
    { topicKey: "msg:root", taskId: undefined, delegations: [{ messageId: "unbound" }] },
  ]);
});

test("recovered delegations distinguish old and early new reports when the provider reuses a turn ID", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-topic-recovery-report-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const dispatch = {
    workspaceId: "workspace",
    mainAgentId: "main",
    serverId: "local",
    agentId: "child",
    messageId: "dispatch",
    rootMessageId: "root",
    rootPromptText: "Run the task",
    turnId: "reused-provider-turn",
  };
  const first = new TopicDelegationStore(home);
  const { turnId, ...assignment } = dispatch;
  await first.admit(assignment);
  await first.associateRun(dispatch, "original-run");
  await first.start(dispatch);
  await first.recordReport(dispatch, "old-blocker", "blocked");
  const recovered = new TopicDelegationStore(home);
  expect(await recovered.associateRecoveryRun(dispatch, "recovery-run")).toBe(true);
  const originalReceipt = { messageId: dispatch.messageId, runToken: "original-run" };
  const recoveryReceipt = { ...originalReceipt, runToken: "recovery-run" };
  expect(await recovered.resolveReportDispatch(dispatch, undefined, recoveryReceipt)).toEqual({
    hasDispatch: true,
    hasAmbiguousSource: true,
  });
  expect(
    await recovered.resolveReportDispatch(dispatch, originalReceipt, recoveryReceipt),
  ).toMatchObject({ identity: originalReceipt, turnId: dispatch.turnId });
  expect(
    await recovered.resolveReportDispatch(dispatch, recoveryReceipt, recoveryReceipt),
  ).toMatchObject({ identity: recoveryReceipt, turnId: recoveryReceipt.runToken });
  const other = { ...assignment, messageId: "another-dispatch" };
  await recovered.admit(other);
  await recovered.start({ ...other, turnId });
  await recovered.reserveReportRun(dispatch, "early-recovery", recoveryReceipt.runToken);
  const replay = new TopicDelegationStore(home);
  expect(
    await replay.forReport({
      ...dispatch,
      messageId: undefined,
      reportId: "early-recovery",
    }),
  ).toMatchObject({ messageId: dispatch.messageId, reportIds: ["old-blocker"] });
  await recovered.recordReport(
    { ...dispatch, turnId: recoveryReceipt.runToken },
    "early-recovery",
    "blocked",
  );
  await recovered.confirmRecoveryRun(dispatch, "recovery-run", turnId);
  await recovered.recordReport(
    { ...dispatch, reportRunToken: originalReceipt.runToken },
    "late-original",
    "completed",
  );
  const reopened = new TopicDelegationStore(home);
  expect(await reopened.forReport(dispatch)).toMatchObject({
    status: "running",
    reportIds: ["old-blocker", "early-recovery", "late-original"],
    reportRuns: [
      { reportId: "old-blocker", token: "original-run" },
      { reportId: "early-recovery", token: "recovery-run" },
      { reportId: "late-original", token: "original-run" },
    ],
  });
});

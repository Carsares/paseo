import { expect, test, vi } from "vitest";
import { MentionGrantStore } from "./mention-grant-store.js";

const scope = { workspaceId: "work", topicKey: "message:one" };
const mention = {
  pluginId: "directory",
  channel: "chat",
  contactId: "contact",
  operator: "send",
  displayName: "client supplied",
  targetType: "person" as const,
};

function setup() {
  let now = 0;
  const resolveMentionTarget = vi.fn(async () => ({
    instanceId: "instance",
    channel: "chat",
    candidate: {
      ...mention,
      displayName: "canonical",
      targetType: "group" as const,
      deliveryPolicy: "group_or_external_confirm" as const,
      identities: ["user" as const, "bot" as const],
    },
    target: { chat: "canonical-id" },
    targetSummary: "Canonical summary",
  }));
  const executeMentionOperator = vi.fn(async () => ({ status: "executed" as const, data: {} }));
  const store = new MentionGrantStore({ resolveMentionTarget, executeMentionOperator }, () => now);
  return {
    store,
    executeMentionOperator,
    expire: () => {
      now += 600_000;
    },
  };
}

test("binds the canonical recipient, scope, operator, policy and allowed identity", async () => {
  const { store, executeMentionOperator } = setup();
  const grantToken = (await store.issue(scope, { ...mention, identity: "bot" }))!;
  expect(grantToken).toHaveLength(43);
  expect(await store.issue(scope, { ...mention, channel: "other" })).toBeNull();
  const request = {
    agentId: "caller",
    pluginId: "directory",
    operator: "send",
    grantToken,
    confirm: false,
    dryRun: false,
    input: { text: "hi" },
  };
  await expect(store.execute(request, scope, [])).rejects.toThrow("invalid");
  await expect(
    store.execute(request, { ...scope, topicKey: "other" }, [grantToken]),
  ).rejects.toThrow("invalid");
  await expect(
    store.execute(request, { ...scope, workspaceId: "other" }, [grantToken]),
  ).rejects.toThrow("invalid");
  await expect(
    store.execute({ ...request, operator: "other" }, scope, [grantToken]),
  ).rejects.toThrow("invalid");
  await expect(
    store.execute({ ...request, identity: "user" }, scope, [grantToken]),
  ).rejects.toThrow("identity");
  await expect(store.execute(request, scope, [grantToken])).rejects.toThrow("--confirm");
  expect(executeMentionOperator).not.toHaveBeenCalled();
  await store.execute({ ...request, confirm: true, identity: "bot" }, scope, [grantToken]);
  expect(executeMentionOperator).toHaveBeenCalledWith("directory", "instance", request.input, {
    options: { confirm: true, dryRun: false },
    grant: expect.objectContaining({
      displayName: "canonical",
      identity: "bot",
      targetType: "group",
      target: { chat: "canonical-id" },
      targetSummary: "Canonical summary",
    }),
  });
});

test("expires authorization without relying on plugin or caller state", async () => {
  const { store, expire } = setup();
  const grantToken = (await store.issue(scope, mention))!;
  expect(store.forScope([grantToken], scope)).toHaveLength(1);
  expire();
  expect(store.forScope([grantToken], scope)).toEqual([]);
});

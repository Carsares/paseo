import { ServerInfoStatusPayloadSchema } from "@getpaseo/protocol/messages";
import { expect, test, vi } from "vitest";
import { confirmTopicUpgrade, type TopicUpgradeClient } from "@/workspace/upgrade-to-topic/model";
import { legacyHostServerInfo } from "./legacy-persistence-samples";

test("keeps topic upgrade unavailable on a host that supports Main Control only", async () => {
  const workspaceId = "wks_1000000000000001";
  const serverInfo = ServerInfoStatusPayloadSchema.parse(legacyHostServerInfo);
  const client = {
    getLastServerInfoMessage: () => serverInfo,
    findWorkspace: vi.fn<TopicUpgradeClient["findWorkspace"]>().mockResolvedValue(null),
    fetchAgentHistory: vi.fn<TopicUpgradeClient["fetchAgentHistory"]>(),
    updateWorkspaceTopic: vi.fn<TopicUpgradeClient["updateWorkspaceTopic"]>(),
  } satisfies TopicUpgradeClient;

  await expect(confirmTopicUpgrade({ client, workspaceId, selectedId: null })).resolves.toEqual({
    kind: "review",
    plan: { kind: "unsupported" },
  });
  expect(client.findWorkspace).not.toHaveBeenCalled();
  expect(client.fetchAgentHistory).not.toHaveBeenCalled();
  expect(client.updateWorkspaceTopic).not.toHaveBeenCalled();

  const currentClient = {
    ...client,
    getLastServerInfoMessage: () => ({
      ...serverInfo,
      features: { ...serverInfo.features, topicWorkbenchV1: true },
    }),
  };
  await expect(
    confirmTopicUpgrade({ client: currentClient, workspaceId, selectedId: null }),
  ).resolves.toEqual({ kind: "review", plan: { kind: "unavailable" } });
  expect(client.findWorkspace).toHaveBeenCalledExactlyOnceWith(workspaceId);
});

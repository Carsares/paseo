import { mkdtemp, realpath, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { WorkspaceTaskLedgerStore } from "../agent/task-ledger/index.js";
import { FileUploadStore } from "../file-upload/index.js";
import { createTopicReplyRouter } from "../topic-threads/reply-router.js";
import { TopicThreadStore } from "../topic-threads/store.js";
import { resolveTopicPromptAttachments } from "../topic-threads/uploaded-attachments.js";
import { resolveWorkspaceTopic } from "../workspace-registry.js";
import {
  legacyDirectAgent,
  legacyDirectCheckout,
  legacyMainAgent,
  legacyMainCheckout,
  legacyTopicFollowup,
  legacyUploadOwner,
  rewriteLegacyWorkspaceSamples,
  seedLegacyTopicUploadSample,
  seedLegacyWorkspaceSamples,
} from "./legacy-persistence-samples.js";

async function createSampleHome() {
  return mkdtemp(join(await realpath(tmpdir()), "paseo-legacy-persistence-"));
}

const workspaceCases = [
  { workspace: legacyMainCheckout, agent: legacyMainAgent, listError: null },
  {
    workspace: legacyDirectCheckout,
    agent: legacyDirectAgent,
    listError: "Could not list topic entries.",
  },
] as const;

test("keeps Main Control thread access distinct from a direct session across a disk rewrite", async (context) => {
  const paseoHome = await createSampleHome();
  context.onTestFinished(() => rm(paseoHome, { recursive: true, force: true }));
  const before = await seedLegacyWorkspaceSamples(paseoHome);
  const rewrite = {
    displayNameSuffix: " (saved)",
    agentUpdatedAt: "2026-10-02T12:00:00.000Z",
  };

  async function check({ workspaces, agents }: typeof before, written?: typeof rewrite) {
    const router = createTopicReplyRouter({
      serverId: "sample-host",
      store: new TopicThreadStore(paseoHome),
      taskLedger: new WorkspaceTaskLedgerStore(paseoHome),
      readAgent: (id) => agents.get(id),
      dispatch: async () => {
        throw new Error("Listing must not dispatch an agent turn.");
      },
      broadcast: () => {
        throw new Error("Listing must not publish a topic update.");
      },
      logger: createTestLogger(),
    });
    try {
      for (const { workspace, agent, listError } of workspaceCases) {
        const storedWorkspace = await workspaces.get(workspace.workspaceId);
        expect(storedWorkspace).toMatchObject({
          ...workspace,
          displayName: workspace.displayName + (written?.displayNameSuffix ?? ""),
        });
        expect(storedWorkspace).not.toHaveProperty("topic");
        expect(resolveWorkspaceTopic(storedWorkspace, agent.id)).toBe(null);
        const records = await agents.listByWorkspace(workspace.workspaceId);
        expect(records).toEqual([
          expect.objectContaining({
            ...agent,
            updatedAt: written?.agentUpdatedAt ?? agent.updatedAt,
          }),
        ]);
        expect(records[0]?.labels).toEqual(agent.labels);
        const requestId = "list-sample-entries";
        await expect(
          router.list({
            type: "workspace.topic.list_entries.request",
            requestId,
            workspaceId: workspace.workspaceId,
            mainAgentId: agent.id,
          }),
        ).resolves.toEqual({
          type: "workspace.topic.list_entries.response",
          payload: {
            requestId,
            workspaceId: workspace.workspaceId,
            entries: [],
            anchors: [],
            error: listError,
          },
        });
      }
    } finally {
      await router.close();
    }
  }

  await check(before);
  const reopened = await rewriteLegacyWorkspaceSamples({ paseoHome, ...rewrite });
  await check(reopened, rewrite);
});

test("rejects a recorded upload whose physical file was deleted", async (context) => {
  const paseoHome = await createSampleHome();
  context.onTestFinished(() => rm(paseoHome, { recursive: true, force: true }));
  const upload = await seedLegacyTopicUploadSample(paseoHome);
  const uploads = new FileUploadStore({ paseoHome }).getUploadAccess(legacyUploadOwner);
  const readDelivery = () =>
    new TopicThreadStore(paseoHome).getDelivery(legacyTopicFollowup, {
      sourceMessageId: legacyTopicFollowup.sourceMessageId,
    });

  const before = await readDelivery();
  expect(before?.delivery).toEqual({ attachments: [upload] });
  await expect(
    resolveTopicPromptAttachments(before?.delivery.attachments, uploads),
  ).resolves.toEqual({
    files: [upload],
    images: [],
    imageAttachments: [],
  });

  await unlink(upload.path);
  const after = await readDelivery();
  expect(after).toEqual(before);
  await expect(uploads.lookup(upload.id)).resolves.toEqual(upload);
  await expect(
    resolveTopicPromptAttachments(after?.delivery.attachments, uploads),
  ).rejects.toMatchObject({
    code: "ENOENT",
    path: upload.path,
  });
});

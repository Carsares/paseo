import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { UploadedFileAttachment } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import { TopicThreadStore } from "../topic-threads/store.js";
import { FileBackedWorkspaceRegistry } from "../workspace-registry.js";

const timestamp = "2026-10-01T12:00:00.000Z";
const workspaceFields = {
  projectId: "prj_1000000000000001",
  kind: "local_checkout",
  createdAt: timestamp,
  updatedAt: timestamp,
  archivedAt: null,
} as const;

// Keep the historical disk shape: no topic field, with the main role saved on the agent.
export const legacyMainCheckout = {
  ...workspaceFields,
  workspaceId: "wks_1000000000000001",
  cwd: "/sample-project/main",
  displayName: "Main checkout",
} as const;

export const legacyDirectCheckout = {
  ...workspaceFields,
  workspaceId: "wks_1000000000000002",
  cwd: "/sample-project/direct",
  displayName: "Direct checkout",
} as const;

const agentFields = {
  provider: "codex",
  createdAt: timestamp,
  updatedAt: timestamp,
  lastStatus: "closed",
} as const;

export const legacyMainAgent = {
  ...agentFields,
  id: "10000000-0000-4000-8000-000000000001",
  workspaceId: legacyMainCheckout.workspaceId,
  cwd: legacyMainCheckout.cwd,
  labels: { "paseo.workspace-role": "main" },
} as const;

export const legacyDirectAgent = {
  ...agentFields,
  id: "10000000-0000-4000-8000-000000000002",
  workspaceId: legacyDirectCheckout.workspaceId,
  cwd: legacyDirectCheckout.cwd,
  labels: {},
} as const;

function workspaceRegistryPath(paseoHome: string) {
  return join(paseoHome, "projects", "workspaces.json");
}

function openWorkspaceStores(paseoHome: string) {
  const logger = createTestLogger();
  return {
    workspaces: new FileBackedWorkspaceRegistry(workspaceRegistryPath(paseoHome), logger),
    agents: new AgentStorage(join(paseoHome, "agents"), logger),
  };
}

export async function seedLegacyWorkspaceSamples(paseoHome: string) {
  await Promise.all([
    writeJsonFileAtomic(workspaceRegistryPath(paseoHome), [
      legacyMainCheckout,
      legacyDirectCheckout,
    ]),
    writeJsonFileAtomic(
      join(paseoHome, "agents", "sample-project-main", `${legacyMainAgent.id}.json`),
      legacyMainAgent,
    ),
    writeJsonFileAtomic(
      join(paseoHome, "agents", "sample-project-direct", `${legacyDirectAgent.id}.json`),
      legacyDirectAgent,
    ),
  ]);
  return openWorkspaceStores(paseoHome);
}

export async function rewriteLegacyWorkspaceSamples({
  paseoHome,
  displayNameSuffix,
  agentUpdatedAt,
}: {
  paseoHome: string;
  displayNameSuffix: string;
  agentUpdatedAt: string;
}) {
  const { workspaces, agents } = openWorkspaceStores(paseoHome);
  for (const workspace of await workspaces.listAll()) {
    await workspaces.upsert({
      ...workspace,
      displayName: workspace.displayName + displayNameSuffix,
    });
  }
  for (const agent of await agents.listAll()) {
    await agents.upsert({ ...agent, updatedAt: agentUpdatedAt }, { requireWritable: true });
  }
  return openWorkspaceStores(paseoHome);
}

export const legacyUploadOwner = "sample-host-source";
export const legacyUploadContents = "sample attachment\n";
export const legacyTopicFollowup = {
  workspaceId: legacyMainCheckout.workspaceId,
  mainAgentId: legacyMainAgent.id,
  topicKey: "msg:sample-root",
  rootMessageId: "sample-root",
  sourceMessageId: "sample-followup",
  routedAgentId: legacyMainAgent.id,
  text: "Read the sample attachment.",
} as const;

export async function seedLegacyTopicUploadSample(paseoHome: string) {
  const id = "upload_10000000-0000-4000-8000-000000000003";
  const fileName = "sample.txt";
  const file: UploadedFileAttachment = {
    id,
    fileName,
    path: join(paseoHome, "uploads", id, fileName),
    type: "uploaded_file",
    mimeType: "text/plain",
    size: Buffer.byteLength(legacyUploadContents),
  };
  await writeJsonFileAtomic(join(paseoHome, "upload-receipts", `${id}.json`), {
    owner: legacyUploadOwner,
    file,
  });
  await mkdir(dirname(file.path), { recursive: true });
  await writeFile(file.path, legacyUploadContents, { flag: "wx" });

  const store = new TopicThreadStore(paseoHome);
  const { release } = await store.begin(legacyTopicFollowup, undefined, undefined, {
    attachments: [file],
  });
  release?.();
  return file;
}

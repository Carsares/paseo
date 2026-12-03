import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { TopicControlSnapshot } from "@getpaseo/protocol/topic-control";
import {
  originalPermissionKey,
  topicPermissions,
} from "@/agent-stream/topic-card/topic-control-observation";
import type { PendingPermission } from "@/types/shared";
import { isAuthorizationDurableItem, type HostedDurableItem } from "@/durable-items/model";
import type { HostedWorkspaceTodoItem } from "@/todos/model";
import type { CommandCenterContribution } from "./contributions";

export interface PendingPermissionSource {
  serverId: string;
  workspaceId?: string;
  agentId: string;
  request: PendingPermission["request"];
}

type PermissionScope = Pick<TopicControlSnapshot, "workspaceId" | "mainAgentId"> & {
  serverId: string;
};

function permissionKey({ serverId, agentId, request }: PendingPermissionSource) {
  return originalPermissionKey({
    targetServerId: serverId,
    targetAgentId: agentId,
    sourceRequestId: request.id,
  });
}

export async function locatePendingPermission(
  source: PendingPermissionSource,
  scopes: readonly (PermissionScope & {
    client: Pick<DaemonClient, "listWorkspaceTopicControl">;
  })[],
) {
  const requestKey = permissionKey(source);
  const matches = await Promise.all(
    scopes.map(async ({ serverId, workspaceId, mainAgentId, client }) => {
      const scope = { workspaceId, mainAgentId };
      const locations = [];
      let cursor: string | undefined;
      let version: string | undefined;
      const visited = new Set<string>();
      do {
        const { result } = await client.listWorkspaceTopicControl({ ...scope, cursor });
        if (result.status !== "ok") return null;
        const snapshot = result.snapshot;
        const pageVersion = JSON.stringify([snapshot.snapshotEpoch, snapshot.revision]);
        if (
          snapshot.workspaceId !== workspaceId ||
          snapshot.mainAgentId !== mainAgentId ||
          (version !== undefined && version !== pageVersion)
        )
          return null;
        version ??= pageVersion;
        if (
          snapshot.unlocatedPermissions?.some(
            (permission) => originalPermissionKey(permission) === requestKey,
          )
        )
          return null;
        for (const topic of snapshot.topics) {
          if (topic.scope.workspaceId !== workspaceId || topic.scope.mainAgentId !== mainAgentId)
            continue;
          for (const { state, turn, sourceRequestId } of topicPermissions(topic)) {
            if (
              state === "pending" &&
              originalPermissionKey({ ...turn, sourceRequestId }) === requestKey
            )
              locations.push({ serverId, ...topic.scope, requestKey });
          }
        }
        cursor = snapshot.nextCursor ?? undefined;
        if (cursor) {
          if (visited.has(cursor)) return null;
          visited.add(cursor);
        }
      } while (cursor);
      return locations;
    }),
  ).catch(() => null);
  if (!matches || matches.some((entries) => entries === null)) return;
  const locations = matches.flatMap((entries) => entries ?? []);
  return locations.length === 1 ? locations[0] : undefined;
}

export function buildPendingContributions(input: {
  durableItems: readonly HostedDurableItem[];
  todos: readonly HostedWorkspaceTodoItem[];
  permissions?: readonly PendingPermissionSource[];
  title: string;
  workspaceLabel(serverId: string, workspaceId: string): string;
  openDurable(row: HostedDurableItem): void;
  openTodo(row: HostedWorkspaceTodoItem): void;
  openPermission?(row: PendingPermissionSource): void;
}): CommandCenterContribution[] {
  const entries: CommandCenterContribution[] = [];
  function add(identity: readonly string[], label: string, subtitle: string, run: () => void) {
    entries.push({
      id: JSON.stringify(["pending", ...identity]),
      group: "pending",
      groupRank: 0,
      rank: entries.length,
      keywords: [],
      visibility: "always",
      presentation: { kind: "action", title: label, subtitle, sectionTitle: input.title },
      run,
    });
  }
  const permissionKeys = new Set<string>();
  for (const row of input.permissions ?? []) {
    const key = permissionKey(row);
    if (permissionKeys.has(key)) continue;
    permissionKeys.add(key);
    add(
      ["permission", row.serverId, row.agentId, row.request.id],
      row.request.title || row.request.name,
      input.workspaceLabel(row.serverId, row.workspaceId ?? ""),
      () => input.openPermission?.(row),
    );
  }
  for (const row of input.durableItems) {
    const { serverId, item } = row;
    if (item.status !== "pending" || !isAuthorizationDurableItem(item)) continue;
    add(
      ["decision", serverId, item.workspaceId, item.requestId],
      item.title,
      input.workspaceLabel(serverId, item.workspaceId),
      () => input.openDurable(row),
    );
  }
  for (const row of input.todos) {
    const { serverId, item } = row;
    if (item.status !== "pending") continue;
    add(
      ["todo", serverId, item.workspaceId, item.todoId],
      item.title,
      input.workspaceLabel(serverId, item.workspaceId),
      () => input.openTodo(row),
    );
  }
  return entries;
}

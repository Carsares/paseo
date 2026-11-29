import type { QueryClient, QueryStatus } from "@tanstack/react-query";
import type {
  WorkspaceTaskSummary,
  WorkspaceTasksUpdatedMessage,
} from "@getpaseo/protocol/messages";
import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  isHostRuntimeConnected,
  useHostRuntimeSnapshot,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";

export const TASK_LEDGER_REFRESH_MS = 15_000;

export function workspaceTaskRefetchInterval(enabled: boolean) {
  return ({ state }: { state: { status: QueryStatus } }) =>
    enabled && state.status !== "error" ? TASK_LEDGER_REFRESH_MS : false;
}

export function workspaceTasksQueryPrefix(serverId: string, workspaceId: string) {
  return ["workspace-task-ledger", serverId, workspaceId] as const;
}

export function workspaceTasksQueryKey(
  serverId: string,
  workspaceId: string,
  clientGeneration: number | undefined,
  connectionEpoch: number | undefined,
) {
  return [
    ...workspaceTasksQueryPrefix(serverId, workspaceId),
    clientGeneration,
    connectionEpoch,
  ] as const;
}

type WorkspaceTaskSource = Pick<
  HostRuntimeSnapshot,
  "client" | "clientGeneration" | "connectionEpoch"
>;

export function isCurrentWorkspaceTaskSource(serverId: string, source: WorkspaceTaskSource) {
  const current = getHostRuntimeStore().getSnapshot(serverId);
  return (
    current?.connectionStatus === "online" &&
    current.client === source.client &&
    current.clientGeneration === source.clientGeneration &&
    current.connectionEpoch === source.connectionEpoch
  );
}

export async function readWorkspaceTasks(
  queryKey: ReturnType<typeof workspaceTasksQueryKey>,
  signal: AbortSignal,
): Promise<WorkspaceTaskSummary[]> {
  const [, serverId, workspaceId, generation, epoch] = queryKey;
  signal.throwIfAborted();
  const source = getHostRuntimeStore().getSnapshot(serverId);
  if (
    source?.connectionStatus !== "online" ||
    !source.client ||
    source.clientGeneration !== generation ||
    source.connectionEpoch !== epoch
  ) {
    throw new Error("Workspace task ledger is unavailable");
  }
  const tasks = await source.client.listWorkspaceTasks(workspaceId);
  signal.throwIfAborted();
  if (!isCurrentWorkspaceTaskSource(serverId, source)) {
    throw new Error("Host connection changed during the workspace task read");
  }
  return tasks;
}

export function applyWorkspaceTasksUpdateToCache(
  queryClient: QueryClient,
  serverId: string,
  payload: WorkspaceTasksUpdatedMessage["payload"],
): void {
  const source = getHostRuntimeStore().getSnapshot(serverId);
  const queryKey = workspaceTasksQueryKey(
    serverId,
    payload.workspaceId,
    source?.clientGeneration,
    source?.connectionEpoch,
  );
  // A cold list request may have read the ledger before this full update.
  void queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData<WorkspaceTaskSummary[]>(queryKey, payload.tasks);
}

export function subscribeWorkspaceTasksUpdates(
  queryClient: QueryClient,
  serverId: string,
  client: NonNullable<HostRuntimeSnapshot["client"]>,
): () => void {
  const runtime = getHostRuntimeStore();
  let source: WorkspaceTaskSource | undefined;
  let unsubscribePush: (() => void) | undefined;
  const sync = () => {
    if (source && isCurrentWorkspaceTaskSource(serverId, source)) return;
    unsubscribePush?.();
    unsubscribePush = undefined;
    const snapshot = runtime.getSnapshot(serverId);
    source = undefined;
    if (snapshot?.connectionStatus !== "online" || snapshot.client !== client) return;

    // The handshake publishes the new runtime source synchronously, before task frames arrive.
    source = snapshot;
    unsubscribePush = client.onWorkspaceTasksUpdated((payload) => {
      if (source !== snapshot || !isCurrentWorkspaceTaskSource(serverId, snapshot)) return;
      applyWorkspaceTasksUpdateToCache(queryClient, serverId, payload);
    });
  };
  const unsubscribeRuntime = runtime.subscribe(serverId, sync);
  sync();
  return () => {
    source = undefined;
    unsubscribeRuntime();
    unsubscribePush?.();
  };
}

export function applySingleWorkspaceTaskToCache(
  queryClient: QueryClient,
  queryKey: ReturnType<typeof workspaceTasksQueryKey>,
  task: WorkspaceTaskSummary,
): void {
  queryClient.setQueriesData<WorkspaceTaskSummary[]>({ queryKey, exact: true }, (previous) => {
    // A single task cannot stand in for the full list while the first read is pending.
    if (previous === undefined) return undefined;
    const index = previous.findIndex((existing) => existing.taskId === task.taskId);
    if (index < 0) return [...previous, task];
    const next = [...previous];
    next[index] = task;
    return next;
  });
}

export function useWorkspaceTasks(serverId: string, workspaceId: string, active: boolean) {
  const source = useHostRuntimeSnapshot(serverId);
  // COMPAT(workspaceButlerV1): added in v0.18.0, remove gate after 2027-06-01.
  const supportsButler = useHostFeature(serverId, "workspaceButlerV1");
  const available = isHostRuntimeConnected(source) && !!source?.client;
  const enabled = active && available;
  const queryKey = workspaceTasksQueryKey(
    serverId,
    workspaceId,
    source?.clientGeneration,
    source?.connectionEpoch,
  );
  const query = useFetchQuery({
    queryKey,
    // Keep cached data for this workspace, without showing another workspace during a switch.
    dataShape: "value",
    enabled,
    queryFn: ({ signal }) => readWorkspaceTasks(queryKey, signal),
    staleTimeMs: TASK_LEDGER_REFRESH_MS,
    refetchOnMount: true,
    refetchInterval: workspaceTaskRefetchInterval(enabled && !supportsButler),
    retry: false,
  });

  return { query, available };
}

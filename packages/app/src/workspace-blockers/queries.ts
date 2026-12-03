import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useShallow } from "zustand/shallow";
import { useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { WorkspaceTaskSummary } from "@getpaseo/protocol/messages";
import { useRetainedPanelActive } from "@/components/retained-panel";
import {
  TASK_LEDGER_REFRESH_MS,
  readWorkspaceTasks,
  workspaceTasksQueryKey,
} from "@/composer/workspace-task-ledger/query";
import { useFetchQueries } from "@/data/query";
import { useGlobalDurableItems } from "@/durable-items/queries";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import { useHostFeatureMap } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import {
  buildWorkspaceBlockers,
  EMPTY_WORKSPACE_BLOCKERS,
  groupWorkspacePermissions,
  workspaceBlockerScopeKey,
  type WorkspaceBlocker,
  type WorkspaceBlockerScope,
} from "./model";
import { getBlockerObservation, useBlockerObservations } from "./observation";

const MAX_CONCURRENT_TASK_READS = 4;
interface TaskRead {
  scope: WorkspaceBlockerScope;
  start(): void;
}

const taskReads: TaskRead[] = [];
let runningTaskReads = 0;

function findFocusedScope<T>(
  items: readonly T[],
  getScope: (item: T) => WorkspaceBlockerScope,
): number {
  const focused = getFocusedWorkspaceSelection();
  if (!focused) return -1;
  return items.findIndex((item) => {
    const { serverId, workspaceId } = getScope(item);
    return serverId === focused.serverId && workspaceId === focused.workspaceId;
  });
}

function startTaskReads(): void {
  while (runningTaskReads < MAX_CONCURRENT_TASK_READS && taskReads.length > 0) {
    const preferred = findFocusedScope(taskReads, ({ scope }) => scope);
    const [read] = taskReads.splice(Math.max(0, preferred), 1);
    runningTaskReads += 1;
    read.start();
  }
}

function queueWorkspaceTaskRead(
  scope: WorkspaceBlockerScope,
  queryKey: ReturnType<typeof workspaceTasksQueryKey>,
  signal: AbortSignal,
): Promise<WorkspaceTaskSummary[]> {
  return new Promise((resolve, reject) => {
    taskReads.push({
      scope,
      start() {
        void readWorkspaceTasks(queryKey, signal)
          .then(resolve, reject)
          .finally(() => {
            runningTaskReads -= 1;
            startTaskReads();
          });
      },
    });
    startTaskReads();
  });
}

function uniqueServerIds(scopes: readonly WorkspaceBlockerScope[]): string[] {
  return [...new Set(scopes.map(({ serverId }) => serverId))];
}

function collectTaskData(results: UseQueryResult<WorkspaceTaskSummary[]>[]) {
  return results.map(({ data }) => data ?? null);
}

function orderTaskScopes(
  scopes: readonly WorkspaceBlockerScope[],
): readonly WorkspaceBlockerScope[] {
  const preferred = findFocusedScope(scopes, (scope) => scope);
  if (preferred <= 0) return scopes;
  return [scopes[preferred], ...scopes.slice(0, preferred), ...scopes.slice(preferred + 1)];
}

type TaskConnection = [generation: number | null, epoch: number | null, online: boolean];

function useTaskConnections(serverIds: readonly string[]) {
  const runtime = getHostRuntimeStore();
  const subscribe = useCallback(
    (listener: () => void) => {
      const releases = serverIds.map((id) => runtime.subscribe(id, listener));
      return () => releases.forEach((release) => release());
    },
    [runtime, serverIds],
  );
  const read = () =>
    JSON.stringify(
      serverIds.map((id): TaskConnection => {
        const source = runtime.getSnapshot(id);
        return [
          source?.clientGeneration ?? null,
          source?.connectionEpoch ?? null,
          source?.connectionStatus === "online" && !!source.client,
        ];
      }),
    );
  const serialized = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => {
    const sources = JSON.parse(serialized) as TaskConnection[];
    return new Map(serverIds.map((id, index) => [id, sources[index]]));
  }, [serialized, serverIds]);
}

function useLegacyTaskRefresh(
  scopes: readonly WorkspaceBlockerScope[],
  connections: ReadonlyMap<string, TaskConnection>,
): void {
  const cache = useQueryClient();
  const hasScopes = scopes.length > 0;
  const refreshVisible = useStableEvent(async () => {
    const cutoff = Date.now() - TASK_LEDGER_REFRESH_MS;
    const reads = orderTaskScopes(scopes).map(({ serverId, workspaceId }) => {
      const [generation, epoch] = connections.get(serverId) ?? [];
      const queryKey = workspaceTasksQueryKey(
        serverId,
        workspaceId,
        generation ?? undefined,
        epoch ?? undefined,
      );
      if ((cache.getQueryState(queryKey)?.dataUpdatedAt ?? 0) > cutoff) return;
      return cache.refetchQueries(
        { queryKey, exact: true, type: "active" },
        { cancelRefetch: false },
      );
    });
    await Promise.all(reads);
  });
  useEffect(() => {
    if (!hasScopes) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      await refreshVisible();
      if (!stopped) timer = setTimeout(() => void refresh(), TASK_LEDGER_REFRESH_MS);
    }
    timer = setTimeout(() => void refresh(), TASK_LEDGER_REFRESH_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [hasScopes, refreshVisible]);
}

const EMPTY_SCOPES: readonly WorkspaceBlockerScope[] = [];

export function useWorkspaceBlockerTasks(
  scopes: readonly WorkspaceBlockerScope[],
  { active, refreshLegacy }: { active: boolean; refreshLegacy: boolean },
): ReadonlyMap<string, readonly WorkspaceTaskSummary[]> {
  const appVisible = useAppVisible();
  const cache = useQueryClient();
  const serverIds = useMemo(() => uniqueServerIds(scopes), [scopes]);
  const connections = useTaskConnections(serverIds);
  const ledgerSupported = useHostFeatureMap(serverIds, "workspaceTaskLedger");
  const dispositions = useHostFeatureMap(serverIds, "workspaceBlockerDispositions");
  const observedIds = serverIds.filter((id) => dispositions.get(id));
  const subscribed = useBlockerObservations(observedIds, active && appVisible);
  // COMPAT(workspaceButlerV1): added in v0.18.0, remove gate after 2027-06-01.
  const pushSupported = useHostFeatureMap(serverIds, "workspaceButlerV1");
  const supportedScopes = useMemo(
    () => orderTaskScopes(scopes.filter(({ serverId }) => ledgerSupported.get(serverId))),
    [ledgerSupported, scopes],
  );
  const legacyScopes = useMemo(() => {
    if (!active || !appVisible || !refreshLegacy) return EMPTY_SCOPES;
    return supportedScopes.filter(
      ({ serverId }) =>
        !pushSupported.get(serverId) &&
        !dispositions.get(serverId) &&
        connections.get(serverId)?.[2],
    );
  }, [
    active,
    appVisible,
    connections,
    dispositions,
    pushSupported,
    refreshLegacy,
    supportedScopes,
  ]);
  useLegacyTaskRefresh(legacyScopes, connections);
  const data = useFetchQueries(
    supportedScopes.map((scope) => {
      const { serverId, workspaceId } = scope;
      const [generation, epoch, online] = connections.get(serverId) ?? [];
      const needsSubscription = dispositions.get(serverId) === true;
      const enabled =
        active && appVisible && online === true && (!needsSubscription || subscribed.has(serverId));
      const queryKey = workspaceTasksQueryKey(
        serverId,
        workspaceId,
        generation ?? undefined,
        epoch ?? undefined,
      );
      return {
        queryKey,
        enabled,
        dataShape: "value" as const,
        queryFn: ({ signal }: { signal: AbortSignal }) => {
          if (needsSubscription && !getBlockerObservation(cache, serverId)?.subscribed)
            throw new Error("Workspace blocker updates are unavailable");
          return queueWorkspaceTaskRead(scope, queryKey, signal);
        },
        staleTimeMs: TASK_LEDGER_REFRESH_MS,
        refetchOnMount: true,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        retry: false as const,
      };
    }),
    collectTaskData,
  );
  return useMemo(() => {
    const tasks = new Map<string, readonly WorkspaceTaskSummary[]>();
    supportedScopes.forEach((scope, index) => {
      const items = data[index];
      if (items) tasks.set(workspaceBlockerScopeKey(scope), items);
    });
    return tasks;
  }, [data, supportedScopes]);
}

export function useWorkspaceBlockerPermissions(serverIds: readonly string[]) {
  const permissions = useSessionStore(
    useShallow((state) => serverIds.map((id) => state.sessions[id]?.pendingPermissions)),
  );
  const agents = useSessionStore(
    useShallow((state) => serverIds.map((id) => state.sessions[id]?.agents)),
  );
  const agentDetails = useSessionStore(
    useShallow((state) => serverIds.map((id) => state.sessions[id]?.agentDetails)),
  );
  return useMemo(
    () =>
      groupWorkspacePermissions(
        serverIds.map((serverId, index) => ({
          serverId,
          permissions: permissions[index],
          agents: agents[index],
          agentDetails: agentDetails[index],
        })),
      ),
    [agentDetails, agents, permissions, serverIds],
  );
}

export function useWorkspaceBlockers(
  serverId: string,
  workspaceId: string,
  active = true,
): readonly WorkspaceBlocker[] {
  const paneActive = useRetainedPanelActive();
  const appVisible = useAppVisible();
  const serverIds = useMemo(() => [serverId], [serverId]);
  const dispositions = useHostFeatureMap(serverIds, "workspaceBlockerDispositions");
  const observedIds = useMemo(
    () => (dispositions.get(serverId) ? serverIds : []),
    [dispositions, serverId, serverIds],
  );
  useBlockerObservations(observedIds, active && paneActive && appVisible);
  const permissions = useWorkspaceBlockerPermissions(serverIds);
  const { items } = useGlobalDurableItems();
  const { agents, agentDetails, workspaceLabel } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const workspaces = session?.workspaces;
      const key = resolveWorkspaceMapKeyByIdentity({ workspaces, workspaceId });
      const workspace = key === null ? undefined : workspaces?.get(key);
      return {
        agents: session?.agents,
        agentDetails: session?.agentDetails,
        workspaceLabel: workspace?.name,
      };
    }),
  );
  return useMemo(() => {
    if (!active) return EMPTY_WORKSPACE_BLOCKERS;
    const key = workspaceBlockerScopeKey({ serverId, workspaceId });
    const durableItems = items
      .filter((row) => row.serverId === serverId && row.item.workspaceId === workspaceId)
      .map(({ item }) => item);
    return buildWorkspaceBlockers({
      serverId,
      workspaceId,
      workspaceLabel: workspaceLabel ?? workspaceId,
      permissions: permissions.get(key),
      durableItems,
      agentLabel: (agentId) =>
        (agents?.get(agentId) ?? agentDetails?.get(agentId))?.title ?? undefined,
    });
  }, [active, agentDetails, agents, items, permissions, serverId, workspaceId, workspaceLabel]);
}

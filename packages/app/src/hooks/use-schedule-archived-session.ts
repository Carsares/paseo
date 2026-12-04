import type { FetchAgentTimelinePayload } from "@getpaseo/client/internal/daemon-client";
import type { ScheduleRunWorkspace } from "@getpaseo/protocol/schedule/types";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import {
  extractScheduleRpcErrorMessage,
  scheduleWorkbenchPlansQueryBaseKey,
  scheduleWorkbenchRunsQueryBaseKey,
} from "@/schedules/schedule-workbench-queries";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  planTimelineOlderFetch,
  planTimelineTailFetch,
  type TimelineSyncCursor,
} from "@/timeline/timeline-sync-plan";
import {
  useWorkspaceRecovery,
  type WorkspaceRecoveryController,
  type WorkspaceRecoveryModel,
} from "@/workspace-recovery/use-workspace-recovery";

export type ArchivedTimelineEntry = FetchAgentTimelinePayload["entries"][number];

export type ArchivedSessionAvailability =
  | "ready"
  | "no-agent"
  | "missing-workspace"
  | "host-offline";

export interface UseScheduleArchivedSessionInput {
  serverId: string | null;
  workspace: ScheduleRunWorkspace | null;
  enabled: boolean;
}

export interface UseScheduleArchivedSessionResult {
  availability: ArchivedSessionAvailability;
  entries: ArchivedTimelineEntry[];
  hasOlder: boolean;
  isLoading: boolean;
  isLoadingOlder: boolean;
  timelineError: string | null;
  loadOlder: () => Promise<void>;
  reload: () => Promise<void>;
  recovery: WorkspaceRecoveryController;
  canRestore: boolean;
  isRestoring: boolean;
  restoreError: string | null;
  restoreAndOpen: () => Promise<boolean>;
}

function resolveArchivedAvailability(input: {
  serverId: string | null;
  isConnected: boolean;
  hasClient: boolean;
  workspace: ScheduleRunWorkspace | null;
}): ArchivedSessionAvailability {
  if (!input.serverId || !input.isConnected || !input.hasClient) {
    return "host-offline";
  }
  const state = input.workspace?.state ?? "uncreated";
  if (state === "missing" || state === "uncreated" || !input.workspace?.workspaceId) {
    return "missing-workspace";
  }
  if (!input.workspace.agentId) {
    return "no-agent";
  }
  return "ready";
}

function mergeOlderTimelineEntries(
  older: readonly ArchivedTimelineEntry[],
  existing: readonly ArchivedTimelineEntry[],
): ArchivedTimelineEntry[] {
  const seen = new Set<string>();
  const merged: ArchivedTimelineEntry[] = [];
  for (const entry of [...older, ...existing]) {
    const key = `${entry.seqStart}:${entry.seqEnd}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

function readRecoveryRestoreState(state: WorkspaceRecoveryModel): {
  isRestoring: boolean;
  error: string | null;
} {
  if (state.kind !== "recoverable") {
    return { isRestoring: false, error: null };
  }
  return {
    isRestoring: state.phase === "restoring",
    error: state.phase === "failed" ? state.error : null,
  };
}

function canRestoreArchivedWorkspace(input: {
  serverId: string | null;
  workspaceId: string | null;
  workspaceState: ScheduleRunWorkspace["state"];
  isConnected: boolean;
  hasClient: boolean;
  recoveryKind: WorkspaceRecoveryModel["kind"];
}): boolean {
  return Boolean(
    input.serverId &&
    input.workspaceId &&
    input.workspaceState === "archived" &&
    input.isConnected &&
    input.hasClient &&
    input.recoveryKind === "recoverable",
  );
}

export function useScheduleArchivedSession(
  input: UseScheduleArchivedSessionInput,
): UseScheduleArchivedSessionResult {
  const { serverId, workspace, enabled } = input;
  const queryClient = useQueryClient();
  const normalizedServerId = serverId ?? "";
  const client = useHostRuntimeClient(normalizedServerId);
  const isConnected = useHostRuntimeIsConnected(normalizedServerId);
  const workspaceId = workspace?.workspaceId ?? null;
  const agentId = workspace?.agentId ?? null;
  const workspaceState = workspace?.state ?? "uncreated";

  const availability = resolveArchivedAvailability({
    serverId,
    isConnected,
    hasClient: client !== null,
    workspace,
  });
  const canReadTimeline = enabled && availability === "ready" && Boolean(client && agentId);

  const recovery = useWorkspaceRecovery({
    serverId: normalizedServerId,
    workspaceId: workspaceId ?? "",
    enabled: Boolean(enabled && serverId && workspaceId && workspaceState === "archived"),
  });

  const [entries, setEntries] = useState<ArchivedTimelineEntry[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [startCursor, setStartCursor] = useState<TimelineSyncCursor | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [isRestoringDirect, setIsRestoringDirect] = useState(false);
  const [directRestoreError, setDirectRestoreError] = useState<string | null>(null);

  const targetKey = canReadTimeline ? `${serverId}\u0000${agentId}` : null;
  const activeKeyRef = useRef<string | null>(targetKey);
  const generationRef = useRef(0);
  const loadingOlderRef = useRef(false);
  activeKeyRef.current = targetKey;

  const fetchTail = useCallback(async () => {
    if (!canReadTimeline || !client || !agentId || !targetKey) {
      return;
    }
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    loadingOlderRef.current = false;

    setIsLoading(true);
    setIsLoadingOlder(false);
    setTimelineError(null);
    setEntries([]);
    setHasOlder(false);
    setStartCursor(null);

    try {
      const response = await client.fetchAgentTimeline(agentId, {
        ...planTimelineTailFetch(),
        timeout: 10_000,
      });
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      if (response.error) {
        setTimelineError(response.error);
        return;
      }
      setEntries(response.entries);
      setHasOlder(response.hasOlder);
      setStartCursor(response.startCursor);
    } catch (error) {
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      setTimelineError(extractScheduleRpcErrorMessage(error));
    } finally {
      if (activeKeyRef.current === targetKey && generationRef.current === generation) {
        setIsLoading(false);
      }
    }
  }, [agentId, canReadTimeline, client, targetKey]);

  useEffect(() => {
    setDirectRestoreError(null);
    if (!targetKey) {
      generationRef.current += 1;
      setEntries([]);
      setHasOlder(false);
      setStartCursor(null);
      setIsLoading(false);
      setIsLoadingOlder(false);
      setTimelineError(null);
      return;
    }
    void fetchTail();
  }, [fetchTail, targetKey]);

  const loadOlder = useCallback(async () => {
    if (
      !canReadTimeline ||
      !client ||
      !agentId ||
      !targetKey ||
      !hasOlder ||
      !startCursor ||
      loadingOlderRef.current
    ) {
      return;
    }
    const generation = generationRef.current;
    loadingOlderRef.current = true;
    setIsLoadingOlder(true);
    setTimelineError(null);

    try {
      const response = await client.fetchAgentTimeline(agentId, {
        ...planTimelineOlderFetch(startCursor),
        timeout: 10_000,
      });
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      if (response.error) {
        setTimelineError(response.error);
        return;
      }
      setEntries((prev) => mergeOlderTimelineEntries(response.entries, prev));
      setHasOlder(response.hasOlder);
      setStartCursor(response.startCursor);
    } catch (error) {
      if (activeKeyRef.current !== targetKey || generationRef.current !== generation) {
        return;
      }
      setTimelineError(extractScheduleRpcErrorMessage(error));
    } finally {
      if (activeKeyRef.current === targetKey && generationRef.current === generation) {
        loadingOlderRef.current = false;
        setIsLoadingOlder(false);
      }
    }
  }, [agentId, canReadTimeline, client, hasOlder, startCursor, targetKey]);

  const canRestore = canRestoreArchivedWorkspace({
    serverId,
    workspaceId,
    workspaceState,
    isConnected,
    hasClient: client !== null,
    recoveryKind: recovery.state.kind,
  });

  const restoreAndOpen = useCallback(async (): Promise<boolean> => {
    if (!serverId || !workspaceId || !client || !isConnected || isRestoringDirect) {
      return false;
    }
    setIsRestoringDirect(true);
    setDirectRestoreError(null);
    try {
      await client.restoreWorkspace(workspaceId);
      void queryClient.invalidateQueries({ queryKey: scheduleWorkbenchPlansQueryBaseKey });
      void queryClient.invalidateQueries({ queryKey: scheduleWorkbenchRunsQueryBaseKey });
      navigateToWorkspace({
        serverId,
        workspaceId,
        ...(agentId ? { target: { kind: "agent", agentId } } : {}),
      });
      return true;
    } catch (error) {
      setDirectRestoreError(extractScheduleRpcErrorMessage(error));
      return false;
    } finally {
      setIsRestoringDirect(false);
    }
  }, [agentId, client, isConnected, isRestoringDirect, queryClient, serverId, workspaceId]);

  const recoveryRestore = readRecoveryRestoreState(recovery.state);

  return {
    availability,
    entries,
    hasOlder,
    isLoading,
    isLoadingOlder,
    timelineError,
    loadOlder,
    reload: fetchTail,
    recovery,
    canRestore,
    isRestoring: isRestoringDirect || recoveryRestore.isRestoring,
    restoreError: directRestoreError ?? recoveryRestore.error,
    restoreAndOpen,
  };
}

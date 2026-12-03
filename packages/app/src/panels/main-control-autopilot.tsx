import type {
  MainControlAutopilotAction as AutopilotAction,
  MainControlAutopilotScope as AutopilotScope,
  MainControlAutopilotState as AutopilotState,
} from "@getpaseo/client";
import {
  DaemonConnectionError,
  MainControlAutopilotRequestError,
  type DaemonClient,
} from "@getpaseo/client/internal/daemon-client";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Pause, Play, RotateCw } from "lucide-react-native";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuHint,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useWorkspaceTasks } from "@/composer/workspace-task-ledger/query";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceTopicEntries } from "@/topic-threads/queries";
import type { TopicControlObservation } from "@/agent-stream/topic-card/topic-control-observation";

type WriteAuthority = Pick<TopicControlObservation, "access" | "signal"> | null;

interface AutopilotProps {
  workspaceId: string;
  topicKey: string;
  serverId: string;
  controlAuthority?: WriteAuthority;
}

export function MainControlAutopilot({
  serverId,
  workspaceId,
  topicKey,
  controlAuthority,
}: AutopilotProps) {
  const supported = useHostFeature(serverId, "mainControlAutopilot");
  const active = useRetainedPanelActive();
  if (!supported || !active) return null;
  return (
    <AutopilotHost
      key={JSON.stringify([serverId, workspaceId, topicKey])}
      serverId={serverId}
      workspaceId={workspaceId}
      topicKey={topicKey}
      controlAuthority={controlAuthority}
    />
  );
}

function AutopilotHost({ serverId, workspaceId, topicKey, controlAuthority }: AutopilotProps) {
  const host = getHostRuntimeStore();
  const subscribe = useCallback(
    (notify: () => void) => host.subscribe(serverId, notify),
    [host, serverId],
  );
  const getConnection = useCallback(() => {
    const snapshot = host.getSnapshot(serverId);
    return snapshot?.connectionStatus === "online" && snapshot.client
      ? `${snapshot.clientGeneration}:${snapshot.connectionEpoch}`
      : null;
  }, [host, serverId]);
  const connection = useSyncExternalStore(subscribe, getConnection, getConnection);
  const client = host.getSnapshot(serverId)?.client;
  const isCurrentConnection = useCallback(
    () => getConnection() === connection && host.getSnapshot(serverId)?.client === client,
    [client, connection, getConnection, host, serverId],
  );
  if (connection === null || !client) return null;
  return (
    <ConnectedAutopilot
      key={connection}
      connection={connection}
      client={client}
      serverId={serverId}
      workspaceId={workspaceId}
      topicKey={topicKey}
      controlAuthority={controlAuthority}
      isCurrentConnection={isCurrentConnection}
    />
  );
}

interface AutopilotSession {
  refresh(): Promise<void>;
  update(action: AutopilotAction, displayedState?: AutopilotState): Promise<void>;
}

type AutopilotOperation = "read" | "update" | "pause";
interface AutopilotError {
  operation: AutopilotOperation;
  label: ReturnType<typeof autopilotErrorLabel> | "mainControlAutopilot.waitingApproval";
  accessDenied: boolean;
}
type ObservationEvent =
  | { kind: "push"; state: AutopilotState }
  | { kind: "mutation"; scope: AutopilotScope; error?: AutopilotError }
  | { kind: "refresh"; scope: AutopilotScope };

class AutopilotObservation {
  private listeners = new Set<(event: ObservationEvent) => void>();
  private writeListeners = new Set<() => void>();
  private unsubscribe?: () => void;
  readonly mutations = new Map<string, AutopilotAction>();
  private deniedWorkspaces = new Set<string>();
  pushVersion = 0;

  constructor(readonly connection: string) {}

  allowsWrite(workspaceId: string) {
    return !this.deniedWorkspaces.has(workspaceId);
  }

  setWriteDenied(workspaceId: string, denied: boolean) {
    if (this.deniedWorkspaces.has(workspaceId) === denied) return;
    if (denied) this.deniedWorkspaces.add(workspaceId);
    else this.deniedWorkspaces.delete(workspaceId);
    for (const notify of this.writeListeners) notify();
  }

  subscribeWriteAccess(listener: () => void) {
    this.writeListeners.add(listener);
    return () => this.writeListeners.delete(listener);
  }

  emit(event: ObservationEvent) {
    for (const notify of this.listeners) notify(event);
  }

  observe(client: DaemonClient, listener: (event: ObservationEvent) => void) {
    this.listeners.add(listener);
    if (!this.unsubscribe) {
      let subscribed = true;
      const stop = client.onMainControlAutopilotChanged((state) => {
        if (!subscribed) return;
        this.pushVersion += 1;
        this.emit({ kind: "push", state });
      });
      this.unsubscribe = () => {
        subscribed = false;
        stop();
      };
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    };
  }
}

const observations = new WeakMap<DaemonClient, AutopilotObservation>();

function observationFor(client: DaemonClient, connection: string) {
  const previous = observations.get(client);
  if (previous?.connection === connection) return previous;
  const observation = new AutopilotObservation(connection);
  observations.set(client, observation);
  return observation;
}

function scopeKey({ workspaceId, topicKey }: AutopilotScope) {
  return JSON.stringify([workspaceId, topicKey]);
}

function sameScope(left: AutopilotScope, right: AutopilotScope) {
  return left.workspaceId === right.workspaceId && left.topicKey === right.topicKey;
}

function requestAutopilotUpdate(
  client: DaemonClient,
  scope: AutopilotScope,
  action: AutopilotAction,
  expectedRevision?: number,
) {
  return client.updateMainControlAutopilot({
    ...scope,
    action,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  });
}

interface WorkspaceAutopilotProps {
  serverId: string;
  workspaceId: string;
  mainAgentId?: string | null;
  enabled: boolean;
  children: ReactNode;
  // Without a confirmed source, the workspace opens its pending decisions list.
  onViewPermission?: (topicKey?: string) => void;
}

type StopTarget = string | null;
interface WorkspaceConnection {
  client: DaemonClient;
  connection: string;
  canWrite: boolean;
  info: NonNullable<ReturnType<DaemonClient["getLastServerInfoMessage"]>>;
}
interface WorkspaceSession {
  refresh: () => void;
  update: (action: AutopilotAction, target?: StopTarget, expectedRevision?: number) => void;
}
interface WorkspaceStatus {
  connection: WorkspaceConnection;
  state?: AutopilotState;
  stopKeys: readonly string[];
  stopKeysCurrent: boolean;
  writable: boolean;
  reading: boolean;
  pauseRevisionRequired: boolean;
  readError?: AutopilotError;
  updateError?: AutopilotError;
  pending?: { action: AutopilotAction; target: StopTarget };
  unconfirmed: ReadonlySet<StopTarget>;
  stopErrors: ReadonlyMap<StopTarget, AutopilotError>;
}

interface TopicPauseRead {
  target: string;
  invalidated: boolean;
  evidenceByTopic: Map<string, Set<string>>;
}

const EMPTY_STOP_KEYS: readonly string[] = [];
const NO_PERMISSION: AutopilotError = {
  operation: "read",
  label: "mainControlAutopilot.accessDenied",
  accessDenied: true,
};

function stopEvidence(state: AutopilotState) {
  return JSON.stringify([
    state.status,
    Boolean(state.inherited),
    Boolean(state.pausePending),
    state.pauseReason === "redline_gate",
    state.unavailableReason === "access_denied",
  ]);
}

function checkTopicStopEvidence(read: TopicPauseRead, state: AutopilotState) {
  if (read.invalidated) return "changed";
  const evidence = new Set(read.evidenceByTopic.get(read.target));
  if (state.topicKey && state.topicKey !== read.target) {
    for (const value of read.evidenceByTopic.get(state.topicKey) ?? []) evidence.add(value);
  }
  if (evidence.size > 1) return "changed";
  return evidence.size === 0 || evidence.has(stopEvidence(state)) ? "current" : "inconsistent";
}

function useWorkspaceAutopilot(
  workspaceId: string,
  connection: WorkspaceConnection | null,
  isCurrent: (source: WorkspaceConnection) => boolean,
) {
  const session = useRef<WorkspaceSession>(null);
  const stopsAwaitingConfirmation = useRef(new Set<StopTarget>());
  const [snapshot, setSnapshot] = useState<WorkspaceStatus>();
  useEffect(() => {
    if (!connection) return;
    const { client } = connection;
    const observation = observationFor(client, connection.connection);
    const scope = { workspaceId };
    const unconfirmed = stopsAwaitingConfirmation.current;
    const stopErrors = new Map<StopTarget, AutopilotError>();
    let alive = true;
    let revision = 0;
    let keysRevision = 0;
    let workspaceRevision: number | undefined;
    let state: AutopilotState | undefined;
    let stopKeys = EMPTY_STOP_KEYS;
    let stopKeysCurrent = false;
    let topicRead: TopicPauseRead | undefined;
    let reading = false;
    let readError: AutopilotError | undefined;
    let updateError: AutopilotError | undefined;
    let pending: WorkspaceStatus["pending"];
    const current = () => alive && isCurrent(connection);
    const writable = () => connection.canWrite && observation.allowsWrite(workspaceId);
    const pauseRevisionRequired = () =>
      workspaceRevision !== undefined ||
      connection.info.features?.mainControlAutopilotRevision === true;
    const publish = () => {
      if (!current()) return;
      setSnapshot({
        connection,
        state,
        stopKeys,
        stopKeysCurrent,
        writable: writable(),
        reading,
        pauseRevisionRequired: pauseRevisionRequired(),
        readError,
        updateError,
        pending,
        unconfirmed: new Set(unconfirmed),
        stopErrors: new Map(stopErrors),
      });
    };
    const confirmStop = (target: StopTarget) => {
      unconfirmed.delete(target);
      stopErrors.delete(target);
    };
    const denyRead = () => {
      state = undefined;
      stopKeys = EMPTY_STOP_KEYS;
      stopKeysCurrent = false;
      readError = NO_PERMISSION;
      observation.setWriteDenied(workspaceId, true);
      publish();
    };
    const isOlderWorkspaceState = (next: AutopilotState) =>
      !next.topicKey &&
      next.revision !== undefined &&
      workspaceRevision !== undefined &&
      next.revision < workspaceRevision;
    const apply = (next: AutopilotState, acceptKeys: boolean) => {
      if (next.unavailableReason === "access_denied") {
        denyRead();
        return;
      }
      if (isOlderWorkspaceState(next)) {
        publish();
        return;
      }
      // Only the host's complete list can remove a topic from the stop controls.
      if (acceptKeys) stopKeysCurrent = next.topicStopKeys !== undefined;
      if (acceptKeys && next.topicStopKeys !== undefined) {
        stopKeys = [...new Set(next.topicStopKeys)];
        if (topicRead && !stopKeys.includes(topicRead.target)) topicRead.invalidated = true;
        for (const target of unconfirmed) {
          if (target !== null && !stopKeys.includes(target)) confirmStop(target);
        }
      }
      if (!next.topicKey) {
        workspaceRevision = next.revision ?? workspaceRevision;
        if (
          topicRead &&
          (state?.pauseReason === "redline_gate") !== (next.pauseReason === "redline_gate")
        ) {
          topicRead.invalidated = true;
        }
        state = next;
        readError = undefined;
        if (
          next.unavailableReason === undefined &&
          !next.pausePending &&
          next.pauseReason !== "redline_gate" &&
          next.status !== "active"
        )
          confirmStop(null);
      }
      publish();
    };
    const refresh = async () => {
      if (!current()) return;
      const requested = ++revision;
      const requestedKeys = keysRevision;
      reading = true;
      if (pauseRevisionRequired()) publish();
      try {
        const next = await client.getMainControlAutopilot(scope);
        if (!current() || revision !== requested) return;
        reading = false;
        validateResponse(scope, next);
        apply(next, keysRevision === requestedKeys);
      } catch (error) {
        if (!current() || revision !== requested) return;
        reading = false;
        readError = autopilotError("read", error);
        if (readError.accessDenied) {
          denyRead();
          return;
        }
        publish();
      }
    };
    const unsubscribeWrite = observation.subscribeWriteAccess(() => {
      if (topicRead && !writable()) topicRead.invalidated = true;
      publish();
    });
    const unsubscribe = observation.observe(client, (event) => {
      if (!current()) return;
      if (event.kind !== "push") {
        if (event.scope.workspaceId === workspaceId && event.kind === "refresh") void refresh();
        return;
      }
      const next = event.state;
      if (next.workspaceId !== workspaceId || next.requestedTopicKey !== undefined) return;
      if (!next.topicKey) {
        if (isOlderWorkspaceState(next) && next.unavailableReason !== "access_denied") return;
        revision += 1;
        reading = false;
      }
      // An event that omits the list cannot certify the keys in an earlier request.
      keysRevision += 1;
      if (topicRead && next.topicKey) {
        const evidence = topicRead.evidenceByTopic.get(next.topicKey) ?? new Set<string>();
        evidence.add(stopEvidence(next));
        topicRead.evidenceByTopic.set(next.topicKey, evidence);
      }
      if (
        next.topicKey &&
        next.pauseReason !== "redline_gate" &&
        stopErrors.get(next.topicKey)?.label === "mainControlAutopilot.waitingApproval"
      ) {
        stopErrors.delete(next.topicKey);
      }
      apply(next, true);
    });
    const canSendUpdate = (action: AutopilotAction, target: StopTarget) => {
      if (!current() || !writable() || pending || !state) return false;
      if (state.pauseReason === "redline_gate" || readError?.accessDenied) return false;
      if (target !== null) return action === "pause" && stopKeys.includes(target);
      return canUpdateWorkspace(state, action, Boolean(readError), unconfirmed.has(null));
    };
    const canSendWorkspacePause = (expectedRevision?: number) => {
      if (!pauseRevisionRequired()) return true;
      if (reading) return false;
      if (expectedRevision !== undefined && state?.revision !== undefined && !readError)
        return true;
      void refresh();
      return false;
    };
    const canContinueTopicPause = (target: string) =>
      current() &&
      writable() &&
      stopKeys.includes(target) &&
      state?.pauseReason !== "redline_gate" &&
      !readError?.accessDenied;
    const recordPauseError = (target: StopTarget, label: AutopilotError["label"]) => {
      stopErrors.set(target, { operation: "pause", label, accessDenied: false });
    };
    const canPauseFromTopicState = (target: string, topic: AutopilotState, rechecked: boolean) => {
      if (topic.pauseReason === "redline_gate") {
        recordPauseError(target, "mainControlAutopilot.waitingApproval");
        return false;
      }
      if (topic.unavailableReason === "access_denied") {
        observation.setWriteDenied(workspaceId, true);
        stopErrors.set(target, NO_PERMISSION);
        return false;
      }
      const stoppable =
        topic.pausePending || (topic.status === "active" && topic.inherited !== true);
      if (stoppable && !rechecked) return true;
      recordPauseError(target, "mainControlAutopilot.pauseError");
      if (!stoppable) void refresh();
      return false;
    };
    const readTopicForPause = async (read: TopicPauseRead, requestedScope: AutopilotScope) => {
      let firstTopicKey: string | undefined;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const topic = await client.getMainControlAutopilot(requestedScope);
        if (!canContinueTopicPause(read.target) || read.invalidated) return;
        validateResponse(requestedScope, topic);
        if (attempt === 0) firstTopicKey = topic.topicKey;
        if (topic.topicKey !== firstTopicKey) return;
        const evidence = checkTopicStopEvidence(read, topic);
        if (evidence === "changed") return;
        // A recheck can explain the conflict, but a fresh click is needed to send a pause.
        if (evidence === "current") return { topic, rechecked: attempt > 0 };
      }
    };
    const sendUpdate = async (
      action: AutopilotAction,
      target: StopTarget,
      requestedScope: AutopilotScope,
      braking: boolean,
      expectedRevision?: number,
    ) => {
      if (braking) unconfirmed.add(target);
      const requested = target === null ? ++revision : revision;
      const requestedKeys = ++keysRevision;
      const next = await requestAutopilotUpdate(client, requestedScope, action, expectedRevision);
      if (!current()) return;
      validateResponse(requestedScope, next);
      const freshKeys = requestedKeys === keysRevision;
      if (target === null ? requested === revision : freshKeys) apply(next, freshKeys);
      if (braking && unconfirmed.has(target) && next.pausePending) {
        recordPauseError(target, "mainControlAutopilot.pauseError");
      }
    };
    const handleUpdateError = (
      error: unknown,
      attempted: {
        action: AutopilotAction;
        target: StopTarget;
        braking: boolean;
        sent: boolean;
        expectedRevision?: number;
      },
    ) => {
      if (!current()) return;
      const { action, target, braking, sent, expectedRevision } = attempted;
      const failure = autopilotError(
        action === "pause" ? "pause" : "update",
        error,
        expectedRevision,
      );
      if (failure.accessDenied) observation.setWriteDenied(workspaceId, true);
      const revisionedWorkspaceStillActive =
        target === null &&
        action === "pause" &&
        expectedRevision !== undefined &&
        state?.status === "active";
      if (!braking) updateError = failure;
      else if (
        !sent ||
        unconfirmed.has(target) ||
        failure.accessDenied ||
        revisionedWorkspaceStillActive
      )
        stopErrors.set(target, failure);
    };
    const refreshAfterUpdate = (updatedScope: AutopilotScope) => {
      observation.emit({ kind: "refresh", scope: updatedScope });
      if (updatedScope.topicKey !== undefined && unconfirmed.has(updatedScope.topicKey)) {
        void refresh();
      }
    };
    const verifyTopicPause = (
      read: TopicPauseRead,
      requestedScope: AutopilotScope,
      result: Awaited<ReturnType<typeof readTopicForPause>>,
      expectedRevision?: number,
    ) => {
      const { target } = read;
      if (!canContinueTopicPause(target)) return false;
      if (!result || checkTopicStopEvidence(read, result.topic) !== "current") {
        recordPauseError(target, "mainControlAutopilot.pauseError");
        if (expectedRevision !== undefined) refreshAfterUpdate(requestedScope);
        return false;
      }
      if (!canPauseFromTopicState(target, result.topic, result.rechecked)) {
        if (expectedRevision !== undefined) refreshAfterUpdate(requestedScope);
        return false;
      }
      if (result.topic.revision !== expectedRevision) {
        recordPauseError(target, "mainControlAutopilot.pauseError");
        refreshAfterUpdate(requestedScope);
        return false;
      }
      return true;
    };
    async function update(
      action: AutopilotAction,
      target: StopTarget = null,
      expectedRevision?: number,
    ) {
      if (!canSendUpdate(action, target)) return;
      if (target === null && action === "pause" && !canSendWorkspacePause(expectedRevision)) return;
      const requestedScope = target === null ? scope : { ...scope, topicKey: target };
      const key = scopeKey(requestedScope);
      if (observation.mutations.has(key)) return;
      pending = { action, target };
      updateError = undefined;
      observation.mutations.set(key, action);
      observation.emit({ kind: "mutation", scope: requestedScope });
      publish();
      const braking = action === "pause" || (action === "disable" && state?.status === "active");
      let sent = false;
      try {
        if (target !== null) {
          const read: TopicPauseRead = { target, invalidated: false, evidenceByTopic: new Map() };
          topicRead = read;
          const result = await readTopicForPause(read, requestedScope);
          if (!verifyTopicPause(read, requestedScope, result, expectedRevision)) return;
          topicRead = undefined;
        } else if (!current() || !writable()) return;
        sent = true;
        await sendUpdate(action, target, requestedScope, braking, expectedRevision);
      } catch (error) {
        handleUpdateError(error, { action, target, braking, sent, expectedRevision });
      } finally {
        topicRead = undefined;
        observation.mutations.delete(key);
        if (current()) {
          pending = undefined;
          observation.emit({ kind: "mutation", scope: requestedScope });
          if (sent) refreshAfterUpdate(requestedScope);
          publish();
        }
      }
    }
    session.current = {
      refresh: () => void refresh(),
      update: (action, target, expectedRevision) => void update(action, target, expectedRevision),
    };
    publish();
    void refresh();
    return () => {
      alive = false;
      session.current = null;
      unsubscribe();
      unsubscribeWrite();
    };
  }, [connection, isCurrent, workspaceId]);
  const refresh = useCallback(() => session.current?.refresh(), []);
  const update = useCallback(
    (action: AutopilotAction, target?: StopTarget, expectedRevision?: number) =>
      session.current?.update(action, target, expectedRevision),
    [],
  );
  return { snapshot: snapshot?.connection === connection ? snapshot : undefined, refresh, update };
}

function canUpdateWorkspace(
  state: AutopilotState,
  action: AutopilotAction,
  readFailed: boolean,
  unconfirmed: boolean,
) {
  if (state.pauseReason === "redline_gate") return false;
  if (action === "pause") return state.status === "active" || Boolean(state.pausePending);
  if (readFailed || unconfirmed || state.pausePending) return false;
  switch (action) {
    case "prepare":
      return state.canPrepare === true;
    case "enable":
      return state.supported === true && state.status === "off";
    case "resume":
      return (
        state.supported === true &&
        state.status === "paused" &&
        (state.pauseReason === "manual_pause" || state.pauseReason === "autopilot_budget_exhausted")
      );
    case "disable":
      return state.status !== "off";
    default:
      return false;
  }
}

type WorkspaceAutopilotContextValue = ReturnType<typeof useWorkspaceAutopilot> & {
  serverId: string;
  workspaceId: string;
  mainAgentId: string | null;
  availability: "offline" | "loading" | "oldHost" | "accessDenied" | "connected";
  viewPermission?: () => void;
};

const WorkspaceAutopilotContext = createContext<WorkspaceAutopilotContextValue | null>(null);

export function WorkspaceAutopilotProvider(props: WorkspaceAutopilotProps) {
  return (
    <WorkspaceAutopilotScopeProvider
      key={JSON.stringify([props.serverId, props.workspaceId])}
      {...props}
    />
  );
}

function WorkspaceAutopilotScopeProvider({
  serverId,
  workspaceId,
  mainAgentId = null,
  enabled,
  children,
  onViewPermission,
}: WorkspaceAutopilotProps) {
  const host = useHostRuntimeSnapshot(serverId);
  const client = enabled && host?.connectionStatus === "online" ? host.client : null;
  const subscribe = useCallback(
    (notify: () => void) =>
      client?.on("status", (message) => {
        if (message.payload.status === "server_info") notify();
      }) ?? (() => {}),
    [client],
  );
  const getServerInfo = useCallback(() => client?.getLastServerInfoMessage() ?? null, [client]);
  const info = useSyncExternalStore(subscribe, getServerInfo, getServerInfo);
  const generation = host ? `${host.clientGeneration}:${host.connectionEpoch}` : null;
  const canRead = info?.permissions?.includes("workspace.read") === true;
  const connection = useMemo<WorkspaceConnection | null>(() => {
    if (!client || !generation || !canRead || info?.features?.mainControlAutopilot !== true)
      return null;
    return {
      client,
      connection: generation,
      canWrite: info.permissions?.includes("workspace.write") === true,
      info,
    };
  }, [canRead, client, generation, info]);
  const currentSource = useRef(connection);
  const previousGrant = useRef<{ client: DaemonClient; generation: string; writable: boolean }>(
    null,
  );
  useLayoutEffect(() => {
    const previous = previousGrant.current;
    if (
      connection?.canWrite &&
      previous?.client === client &&
      previous.generation === generation &&
      !previous.writable
    ) {
      observationFor(connection.client, connection.connection).setWriteDenied(workspaceId, false);
    }
    previousGrant.current =
      client && generation ? { client, generation, writable: connection?.canWrite === true } : null;
    currentSource.current = connection;
    return () => {
      currentSource.current = null;
    };
  }, [client, connection, generation, workspaceId]);
  const isCurrent = useCallback(
    (source: WorkspaceConnection) => {
      const latest = getHostRuntimeStore().getSnapshot(serverId);
      const serverInfo = source.client.getLastServerInfoMessage();
      return (
        currentSource.current === source &&
        latest?.client === source.client &&
        latest.connectionStatus === "online" &&
        `${latest.clientGeneration}:${latest.connectionEpoch}` === source.connection &&
        serverInfo === source.info
      );
    },
    [serverId],
  );
  const { snapshot, refresh, update } = useWorkspaceAutopilot(workspaceId, connection, isCurrent);
  const openPermissionList = useCallback(() => {
    if (connection && isCurrent(connection)) onViewPermission?.();
  }, [connection, isCurrent, onViewPermission]);
  const viewPermission = onViewPermission ? openPermissionList : undefined;
  let availability: WorkspaceAutopilotContextValue["availability"] = "connected";
  if (!client) availability = "offline";
  else if (!info) availability = "loading";
  else if (info.features?.mainControlAutopilot !== true) availability = "oldHost";
  else if (!canRead) availability = "accessDenied";
  const value = useMemo<WorkspaceAutopilotContextValue | null>(
    () =>
      enabled
        ? {
            snapshot,
            refresh,
            update,
            serverId,
            workspaceId,
            mainAgentId,
            availability,
            viewPermission,
          }
        : null,
    [
      availability,
      enabled,
      mainAgentId,
      refresh,
      serverId,
      snapshot,
      update,
      viewPermission,
      workspaceId,
    ],
  );
  return (
    <WorkspaceAutopilotContext.Provider value={value}>
      {children}
    </WorkspaceAutopilotContext.Provider>
  );
}

const themedStatusIcon = (Icon: typeof Pause) =>
  withUnistyles(Icon, (theme) => ({ color: theme.colors.foregroundMuted }));
const PauseIcon = themedStatusIcon(Pause);
const PlayIcon = themedStatusIcon(Play);
const RetryIcon = themedStatusIcon(RotateCw);

export function WorkspaceAutopilotStatus({ compact = false }: { compact?: boolean }) {
  const model = useContext(WorkspaceAutopilotContext);
  if (!model) return null;
  return <WorkspaceAutopilotStatusView compact={compact} model={model} />;
}

function WorkspaceAutopilotStatusView({
  compact,
  model,
}: {
  compact: boolean;
  model: WorkspaceAutopilotContextValue;
}) {
  const { t } = useTranslation();
  const { snapshot, availability } = model;
  const status = workspaceStatus(snapshot);
  const error = workspaceStatusError(snapshot);
  if (isConfirmedOff(snapshot, status, error)) return null;
  const badge = workspaceStatusLabel(availability, snapshot, status);
  const waiting = status === "waitingApproval";
  const detail = workspaceStatusDetail(model, waiting, error);
  const variant = status ? STATUS_VARIANT[status] : missingStatusVariant(error);
  return (
    <View style={styles.headerRow} testID="workspace-autopilot" accessibilityLiveRegion="polite">
      <View style={styles.headerLabel}>
        <StatusBadge size="xs" label={t(badge)} variant={variant} />
      </View>
      {detail && detail !== badge ? (
        <Text style={styles.headerDetail} numberOfLines={1}>
          {t(detail)}
        </Text>
      ) : null}
      <WorkspaceAutopilotHeaderActions compact={compact} model={model} waiting={waiting} />
    </View>
  );
}

function workspaceStatus(snapshot?: WorkspaceStatus) {
  const state = snapshot?.state;
  if (!state) return undefined;
  const pending = snapshot.pending;
  return autopilotStatus(state, pending?.target === null ? pending.action : undefined);
}

function workspaceStatusError(snapshot?: WorkspaceStatus) {
  if (!snapshot) return undefined;
  const { stopKeys, stopErrors, readError, updateError } = snapshot;
  const singleKey = stopKeys.length === 1 ? stopKeys[0] : undefined;
  const topicError = singleKey ? stopErrors.get(singleKey) : undefined;
  return readError ?? stopErrors.get(null) ?? topicError ?? updateError;
}

function workspaceStatusDetail(
  model: WorkspaceAutopilotContextValue,
  waiting: boolean,
  error: AutopilotError | undefined,
) {
  if (waiting)
    return model.viewPermission ? undefined : "mainControlAutopilot.authorizationUnlocated";
  const snapshot = model.snapshot;
  if (snapshot?.stopKeys.length === 1 && snapshot.pending?.target === snapshot.stopKeys[0]) {
    return "mainControlAutopilot.pausing";
  }
  return error?.label;
}

function isConfirmedOff(
  snapshot: WorkspaceStatus | undefined,
  status: ReturnType<typeof workspaceStatus>,
  error: AutopilotError | undefined,
) {
  if (!snapshot) return false;
  const { state } = snapshot;
  const unsupportedAndOff =
    status === "unsupported" &&
    state?.unavailableReason === "main_control_unsupported" &&
    state.status === "off" &&
    state.pauseReason === undefined &&
    !snapshot.stopErrors.size;
  return (
    (status === "off" || unsupportedAndOff) &&
    snapshot.writable &&
    snapshot.stopKeysCurrent &&
    !snapshot.stopKeys.length &&
    !error &&
    !snapshot.pending &&
    !snapshot.unconfirmed.size
  );
}

function WorkspaceAutopilotHeaderActions({
  compact,
  model,
  waiting,
}: {
  compact: boolean;
  model: WorkspaceAutopilotContextValue;
  waiting: boolean;
}) {
  const { t } = useTranslation();
  const { snapshot, refresh, update } = model;
  const showResume = canChangeWorkspace(snapshot, "resume");
  const resume = useCallback(() => update("resume"), [update]);
  const keys = snapshot?.stopKeys ?? EMPTY_STOP_KEYS;
  const viewPermission = waiting ? model.viewPermission : undefined;
  return (
    <>
      {snapshot ? (
        <WorkspacePauseActions
          compact={compact}
          snapshot={snapshot}
          refresh={refresh}
          update={update}
        />
      ) : null}
      {showResume ? (
        <ToolbarButton
          compact={compact}
          disabled={Boolean(snapshot?.pending)}
          label={t("mainControlAutopilot.resume")}
          onPress={resume}
        >
          <PlayIcon size={paneContentToolbarIconSize(compact)} />
        </ToolbarButton>
      ) : null}
      {viewPermission ? (
        <WorkspaceViewPermission compact={compact} onPress={viewPermission} />
      ) : null}
      {!waiting ? <WorkspaceTopicActions compact={compact} model={model} keys={keys} /> : null}
    </>
  );
}

function WorkspacePauseActions({
  compact,
  snapshot,
  refresh,
  update,
}: { compact: boolean; snapshot: WorkspaceStatus } & WorkspaceSession) {
  const { t } = useTranslation();
  const { state, pending, readError, stopErrors, unconfirmed, pauseRevisionRequired, reading } =
    snapshot;
  const expectedRevision = state?.revision;
  const pause = useCallback(
    () => update("pause", null, expectedRevision),
    [expectedRevision, update],
  );
  const showPause = canChangeWorkspace(snapshot, "pause");
  const needsRevision = showPause && pauseRevisionRequired && expectedRevision === undefined;
  const refreshPending = pauseRevisionRequired && reading;
  const showReadRetry = needsRevision || (readError && !readError.accessDenied);
  const retryPause = state?.pausePending || stopErrors.has(null) || unconfirmed.has(null);
  const iconSize = paneContentToolbarIconSize(compact);
  return (
    <>
      {showReadRetry ? (
        <ToolbarButton
          compact={compact}
          disabled={refreshPending}
          label={t("mainControlAutopilot.retry")}
          onPress={refresh}
        >
          <RetryIcon size={iconSize} />
        </ToolbarButton>
      ) : null}
      {showPause && !needsRevision ? (
        <ToolbarButton
          compact={compact}
          disabled={
            Boolean(pending) || refreshPending || (pauseRevisionRequired && Boolean(readError))
          }
          label={t(retryPause ? "mainControlAutopilot.retryPause" : "mainControlAutopilot.pause")}
          onPress={pause}
        >
          <PauseIcon size={iconSize} />
        </ToolbarButton>
      ) : null}
    </>
  );
}

function WorkspaceViewPermission({ compact, onPress }: { compact: boolean; onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <Button
      size="sm"
      variant="ghost"
      style={compact ? styles.headerTouchTarget : undefined}
      onPress={onPress}
    >
      {t("mainControlAutopilot.viewPermission")}
    </Button>
  );
}

function WorkspaceTopicActions({
  compact,
  model,
  keys,
}: {
  compact: boolean;
  model: WorkspaceAutopilotContextValue;
  keys: readonly string[];
}) {
  if (keys.length > 1) return <WorkspaceTopicStops compact={compact} model={model} />;
  const key = keys[0];
  if (!key || !model.snapshot?.writable) return null;
  return (
    <WorkspaceSingleTopicStop
      key={JSON.stringify([model.snapshot.connection.connection, key])}
      compact={compact}
      model={model}
      snapshot={model.snapshot}
      topicKey={key}
    />
  );
}

function missingStatusVariant(error?: AutopilotError): StatusBadgeVariant {
  return error ? "error" : "muted";
}

function workspaceStatusLabel(
  availability: WorkspaceAutopilotContextValue["availability"],
  snapshot: WorkspaceStatus | undefined,
  status: ReturnType<typeof autopilotStatus> | undefined,
) {
  if (availability !== "connected") return `mainControlAutopilot.${availability}` as const;
  if (status === "waitingApproval") return "mainControlAutopilot.waitingApproval";
  if (snapshot?.readError?.accessDenied) return snapshot.readError.label;
  const state = snapshot?.state;
  if (!state || !status) return snapshot?.readError?.label ?? "mainControlAutopilot.loading";
  if (!snapshot.writable) return "mainControlAutopilot.readOnly";
  if (status === "active") return "mainControlAutopilot.workspaceActive";
  if (status === "off" && snapshot.stopKeys.length) return "mainControlAutopilot.independentTopics";
  if (status === "off" && !snapshot.stopKeysCurrent)
    return "mainControlAutopilot.topicStopsUnknown";
  return autopilotStatusLabel(status, state);
}

function canChangeWorkspace(snapshot: WorkspaceStatus | undefined, action: AutopilotAction) {
  if (!snapshot?.writable || !snapshot.state || snapshot.readError?.accessDenied) return false;
  return canUpdateWorkspace(
    snapshot.state,
    action,
    Boolean(snapshot.readError),
    snapshot.unconfirmed.has(null),
  );
}

const noAutopilotWrite = () => false;

function useWorkspaceTopicPause(
  snapshot: WorkspaceStatus,
  workspaceId: string,
  topicKey: string,
  update: WorkspaceSession["update"],
) {
  const { client, connection, info } = snapshot.connection;
  const revisioned =
    snapshot.state?.revision !== undefined || info.features?.mainControlAutopilotRevision === true;
  const isCurrent = useCallback(() => client.getLastServerInfoMessage() === info, [client, info]);
  const { state, refresh, readFailed, reading } = useAutopilot(
    client,
    connection,
    workspaceId,
    topicKey,
    isCurrent,
    noAutopilotWrite,
    revisioned && snapshot.writable,
  );
  // The button binds the topic state already read for this row. The preflight read after
  // selection can reject that click, but cannot supply a different revision for it.
  const expectedRevision = revisioned ? state?.revision : undefined;
  const awaitingRevision = revisioned && (reading || expectedRevision === undefined);
  const pause = useCallback(
    () => update("pause", topicKey, expectedRevision),
    [expectedRevision, topicKey, update],
  );
  return {
    select: readFailed ? refresh : pause,
    loading: awaitingRevision && (reading || !readFailed),
    readFailed,
  };
}

function WorkspaceSingleTopicStop({
  compact,
  model,
  snapshot,
  topicKey,
}: {
  compact: boolean;
  model: WorkspaceAutopilotContextValue;
  snapshot: WorkspaceStatus;
  topicKey: string;
}) {
  const { t } = useTranslation();
  const titles = useAutopilotTopicTitles(model);
  const title = titles.get(topicKey) ?? t("mainControlAutopilot.untitledTopic", { number: 1 });
  const error = snapshot.stopErrors.get(topicKey);
  const { select, readFailed, loading } = useWorkspaceTopicPause(
    snapshot,
    model.workspaceId,
    topicKey,
    model.update,
  );
  const label =
    snapshot.unconfirmed.has(topicKey) || error || readFailed
      ? "mainControlAutopilot.retryPauseTopic"
      : "mainControlAutopilot.pauseTopic";
  if (error?.label === "mainControlAutopilot.waitingApproval" && model.viewPermission) {
    return <WorkspaceViewPermission compact={compact} onPress={model.viewPermission} />;
  }
  return (
    <ToolbarButton
      compact={compact}
      label={t(label, { title })}
      disabled={
        Boolean(snapshot.pending) ||
        loading ||
        error?.label === "mainControlAutopilot.waitingApproval"
      }
      onPress={select}
    >
      <PauseIcon size={paneContentToolbarIconSize(compact)} />
    </ToolbarButton>
  );
}

function WorkspaceTopicStops({
  compact,
  model,
}: {
  compact: boolean;
  model: WorkspaceAutopilotContextValue;
}) {
  const { t } = useTranslation();
  const keys = model.snapshot?.stopKeys ?? EMPTY_STOP_KEYS;
  const label = t("mainControlAutopilot.topicStops", { count: keys.length });
  return (
    <DropdownMenu>
      <ToolbarButton
        compact={compact}
        kind="menu"
        label={label}
        testID="autopilot-topic-stops"
        style={[styles.stopMenuButton, compact && styles.headerTouchTarget]}
      >
        <Text numberOfLines={1} style={styles.stopMenuLabel}>
          {label}
        </Text>
      </ToolbarButton>
      <DropdownMenuContent sheetTitle={label} align="end" scrollable>
        <WorkspaceTopicStopItems model={model} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function WorkspaceTopicStopItems({ model }: { model: WorkspaceAutopilotContextValue }) {
  const { t } = useTranslation();
  const titles = useAutopilotTopicTitles(model);
  const { snapshot, update } = model;
  if (!snapshot) return null;
  return snapshot.stopKeys.map((key, index) => (
    <WorkspaceTopicStopItem
      key={JSON.stringify([snapshot.connection.connection, key])}
      topicKey={key}
      workspaceId={model.workspaceId}
      snapshot={snapshot}
      title={titles.get(key) ?? t("mainControlAutopilot.untitledTopic", { number: index + 1 })}
      update={update}
      viewPermission={model.viewPermission}
    />
  ));
}

function WorkspaceTopicStopItem({
  topicKey,
  workspaceId,
  snapshot,
  title,
  update,
  viewPermission,
}: {
  topicKey: string;
  workspaceId: string;
  snapshot: WorkspaceStatus;
  title: string;
  update: WorkspaceSession["update"];
  viewPermission?: () => void;
}) {
  const { t } = useTranslation();
  const {
    select: pause,
    readFailed,
    loading,
  } = useWorkspaceTopicPause(snapshot, workspaceId, topicKey, update);
  const error = snapshot.stopErrors.get(topicKey);
  const waiting = error?.label === "mainControlAutopilot.waitingApproval";
  const select = waiting ? viewPermission : pause;
  const actionLabel = snapshot.unconfirmed.has(topicKey)
    ? "mainControlAutopilot.retryPause"
    : "mainControlAutopilot.pause";
  const readLabel = loading ? "mainControlAutopilot.loading" : actionLabel;
  const description = error?.label ?? (readFailed ? "mainControlAutopilot.readError" : readLabel);
  return (
    <DropdownMenuItem
      closeOnSelect={false}
      testID={`autopilot-topic-stop-${topicKey}`}
      description={t(description)}
      status={snapshot.pending?.target === topicKey ? "pending" : "idle"}
      pendingLabel={t("mainControlAutopilot.pausing")}
      disabled={
        Boolean(snapshot.pending) || !select || (!waiting && (!snapshot.writable || loading))
      }
      onSelect={select}
    >
      {title}
    </DropdownMenuItem>
  );
}

export function WorkspaceAutopilotDefaultMenuItem() {
  const { t } = useTranslation();
  const model = useContext(WorkspaceAutopilotContext);
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  if (!model) return null;
  return (
    <>
      <DropdownMenuItem
        closeOnSelect={false}
        active={expanded}
        description={t("mainControlAutopilot.workspace")}
        onSelect={toggle}
      >
        {t("mainControlAutopilot.settings")}
      </DropdownMenuItem>
      {expanded ? <WorkspaceAutopilotDefaultOptions model={model} /> : null}
    </>
  );
}

function WorkspaceAutopilotDefaultOptions({ model }: { model: WorkspaceAutopilotContextValue }) {
  const { t } = useTranslation();
  const { snapshot, update, availability } = model;
  const state = snapshot?.state;
  const checked = Boolean(state && state.status !== "off");
  const action = checked ? "disable" : "enable";
  const toggle = useCallback(() => update(action), [action, update]);
  const prepare = useCallback(() => update("prepare"), [update]);
  const notice = workspaceDefaultNotice(availability, snapshot);
  return (
    <>
      {state?.supported && state.pauseReason !== "redline_gate" ? (
        <DropdownMenuCheckboxItem
          checked={checked}
          disabled={!canChangeWorkspace(snapshot, action) || Boolean(snapshot?.pending)}
          onToggle={toggle}
        >
          {t("mainControlAutopilot.workspaceSwitch")}
        </DropdownMenuCheckboxItem>
      ) : null}
      {canChangeWorkspace(snapshot, "prepare") ? (
        <DropdownMenuItem
          closeOnSelect={false}
          disabled={Boolean(snapshot?.pending)}
          onSelect={prepare}
        >
          {t("mainControlAutopilot.prepare")}
        </DropdownMenuItem>
      ) : null}
      {notice ? <DropdownMenuHint>{t(notice)}</DropdownMenuHint> : null}
    </>
  );
}

function workspaceDefaultNotice(
  availability: WorkspaceAutopilotContextValue["availability"],
  snapshot: WorkspaceStatus | undefined,
) {
  if (availability !== "connected") return `mainControlAutopilot.${availability}` as const;
  const error = snapshot?.updateError ?? snapshot?.readError;
  if (error) return error.label;
  const state = snapshot?.state;
  if (!state) return "mainControlAutopilot.loading";
  if (state.pauseReason === "redline_gate") return "mainControlAutopilot.authorizationUnlocated";
  if (!snapshot.writable) return "mainControlAutopilot.readOnly";
  if (state.supported !== true) return autopilotUnavailableLabel(state.unavailableReason);
}

function validateResponse(scope: AutopilotScope, next: AutopilotState) {
  if (scope.workspaceId !== next.workspaceId) throw new Error("Autopilot workspace changed");
  if (scope.topicKey === next.topicKey && next.requestedTopicKey === undefined) return;
  if (
    next.requestedTopicKey === scope.topicKey &&
    scope.topicKey?.startsWith("msg:") &&
    next.topicKey?.startsWith("task:")
  )
    return;
  throw new Error("Autopilot topic changed without a matching alias");
}

function canUpdate(state: AutopilotState, action: AutopilotAction, readFailed = false) {
  if (state.pauseReason === "redline_gate") return false;
  if (state.pausePending) return action === "pause";
  if (action === "pause") return state.status === "active";
  if (action === "disable") return state.status !== "off";
  if (
    action === "resume" &&
    state.pauseReason !== "manual_pause" &&
    state.pauseReason !== "autopilot_budget_exhausted"
  )
    return false;
  return !readFailed && state.supported === true;
}

const UNAVAILABLE_LABELS = {
  workspace_not_topic: "mainControlAutopilot.workspaceNotTopic",
  main_control_unsupported: "mainControlAutopilot.unsupported",
  main_control_unavailable: "mainControlAutopilot.mainControlUnavailable",
  workspace_unavailable: "mainControlAutopilot.workspaceUnavailable",
  topic_unavailable: "mainControlAutopilot.topicUnavailable",
  access_denied: "mainControlAutopilot.accessDenied",
} as const satisfies Record<NonNullable<AutopilotState["unavailableReason"]>, string>;

function autopilotUnavailableLabel(reason: AutopilotState["unavailableReason"]) {
  return reason ? UNAVAILABLE_LABELS[reason] : "mainControlAutopilot.requestUnavailable";
}

function autopilotErrorLabel(
  operation: AutopilotOperation,
  error: unknown,
  expectedRevision?: number,
) {
  if (
    error instanceof MainControlAutopilotRequestError &&
    (operation !== "pause" || error.reason || expectedRevision === undefined)
  ) {
    return autopilotUnavailableLabel(error.reason);
  }
  if (operation === "read") return "mainControlAutopilot.readError";
  if (operation === "pause") return "mainControlAutopilot.pauseError";
  return error instanceof DaemonConnectionError
    ? "mainControlAutopilot.updateError"
    : "mainControlAutopilot.changeUnconfirmed";
}

function autopilotError(
  operation: AutopilotOperation,
  error: unknown,
  expectedRevision?: number,
): AutopilotError {
  return {
    operation,
    label: autopilotErrorLabel(operation, error, expectedRevision),
    accessDenied:
      error instanceof MainControlAutopilotRequestError && error.reason === "access_denied",
  };
}

function useAutopilotWriteAccess(
  client: DaemonClient,
  connection: string,
  workspaceId: string,
  controlAuthority: WriteAuthority | undefined,
) {
  const observation = observationFor(client, connection);
  const authority = useRef(controlAuthority);
  const canWriteFromPermissions = useCallback(() => {
    const permissions = client.getLastServerInfoMessage?.()?.permissions;
    const access = authority.current;
    if (access === undefined) return permissions?.includes("workspace.write") === true;
    return access?.access === "write" && !access.signal.aborted;
  }, [client]);
  const canWriteNow = useCallback(
    () => canWriteFromPermissions() && observation.allowsWrite(workspaceId),
    [canWriteFromPermissions, observation, workspaceId],
  );
  const previousWriteGrant = useRef<boolean | undefined>(undefined);
  const [canWrite, setCanWrite] = useState(canWriteNow);
  const syncWriteGrant = useCallback(() => {
    const writable = canWriteFromPermissions();
    const restored = writable && previousWriteGrant.current === false;
    previousWriteGrant.current = writable;
    if (restored) observation.setWriteDenied(workspaceId, false);
    setCanWrite(canWriteNow());
  }, [canWriteFromPermissions, canWriteNow, observation, workspaceId]);
  useLayoutEffect(() => {
    authority.current = controlAuthority;
    syncWriteGrant();
  }, [controlAuthority, syncWriteGrant]);
  useEffect(() => {
    const unsubscribe = observation.subscribeWriteAccess(syncWriteGrant);
    const stop = client.on?.("status", (message) => {
      if (message.payload.status === "server_info") syncWriteGrant();
    });
    return () => {
      unsubscribe();
      stop?.();
    };
  }, [client, observation, syncWriteGrant]);
  return { canWrite, canWriteNow };
}

function useAutopilot(
  client: DaemonClient,
  connection: string,
  workspaceId: string,
  topicKey: string,
  isCurrentConnection: () => boolean,
  canWriteNow: () => boolean,
  enabled = true,
) {
  const [state, setState] = useState<AutopilotState>();
  const [pending, setPending] = useState<AutopilotAction>();
  const [mutationError, setMutationError] = useState<AutopilotError>();
  const [readError, setReadError] = useState<AutopilotError>();
  const [reading, setReading] = useState(false);
  const session = useRef<AutopilotSession>(null);

  useEffect(() => {
    if (!enabled) return;
    const observation = observationFor(client, connection);
    let scope: AutopilotScope = { workspaceId, topicKey };
    let alive = true;
    let latest: AutopilotState | undefined;
    let readFailed = false;
    // A push or a newer read supersedes requests that are still in flight.
    let revision = 0;
    let readId = 0;
    const isCurrent = () => alive && isCurrentConnection();
    const apply = (next: AutopilotState) => {
      latest = next;
      readFailed = false;
      setState(next);
      setReadError(undefined);
      setMutationError((previous) => {
        if (previous?.operation === "pause" && next.status === "paused" && !next.pausePending)
          return undefined;
        return previous;
      });
    };
    const syncPending = () => setPending(observation.mutations.get(scopeKey(scope)));
    const adopt = (next: AutopilotState) => {
      if (sameScope(scope, next)) return;
      scope = { workspaceId, topicKey: next.topicKey };
      latest = undefined;
      setState(undefined);
      syncPending();
    };
    const refresh = async () => {
      if (!isCurrent()) return;
      const requestedScope = scope;
      const requested = ++revision;
      const read = ++readId;
      const pushVersion = observation.pushVersion;
      setReading(true);
      try {
        const next = await client.getMainControlAutopilot(requestedScope);
        if (!isCurrent() || read !== readId || !sameScope(scope, requestedScope)) return;
        validateResponse(requestedScope, next);
        const resolvedAlias = !sameScope(requestedScope, next);
        adopt(next);
        // A canonical push could have arrived before we knew which task this alias referred to.
        if (resolvedAlias && observation.pushVersion !== pushVersion) void refresh();
        else if (resolvedAlias || requested === revision) apply(next);
      } catch (error) {
        if (isCurrent() && requested === revision) {
          readFailed = true;
          const failure = autopilotError("read", error);
          if (failure.accessDenied) observation.setWriteDenied(workspaceId, true);
          setReadError(failure);
        }
      } finally {
        if (isCurrent() && read === readId) setReading(false);
      }
    };
    const unsubscribe = observation.observe(client, (event) => {
      if (!isCurrent()) return;
      if (event.kind === "mutation") {
        if (!sameScope(event.scope, scope)) return;
        syncPending();
        if (event.error || observation.mutations.has(scopeKey(scope)))
          setMutationError(event.error);
        return;
      }
      if (event.kind === "refresh") {
        if (sameScope(event.scope, scope) || sameScope(event.scope, { workspaceId, topicKey }))
          void refresh();
        return;
      }
      const next = event.state;
      if (next.workspaceId !== workspaceId || next.requestedTopicKey !== undefined) return;
      if (sameScope(scope, next)) {
        revision += 1;
        apply(next);
      } else if (scope.topicKey && next.topicKey === undefined && (!latest || latest.inherited)) {
        void refresh();
      }
    });
    const finishMutation = (
      requestedScope: AutopilotScope,
      action: AutopilotAction,
      failure: AutopilotError | undefined,
      refreshScope: AutopilotScope | undefined,
    ) => {
      observation.mutations.delete(scopeKey(requestedScope));
      if (!isCurrentConnection()) return;
      if (failure?.accessDenied) observation.setWriteDenied(workspaceId, true);
      observation.emit({ kind: "mutation", scope: requestedScope, error: failure });
      if (refreshScope) observation.emit({ kind: "refresh", scope: refreshScope });
      if (action === "pause" && requestedScope.topicKey) {
        observation.emit({ kind: "refresh", scope: { workspaceId } });
      }
    };
    const canStartMutation = (key: string, action: AutopilotAction, shown?: AutopilotState) =>
      isCurrent() &&
      canWriteNow() &&
      !observation.mutations.has(key) &&
      latest !== undefined &&
      (!shown || sameScope(scope, shown)) &&
      canUpdate(latest, action, readFailed);
    session.current = {
      refresh,
      async update(action, displayedState) {
        const requestedScope = scope;
        const key = scopeKey(requestedScope);
        if (!canStartMutation(key, action, displayedState)) return;
        observation.mutations.set(key, action);
        observation.emit({ kind: "mutation", scope: requestedScope });
        const requested = ++revision;
        const pushVersion = observation.pushVersion;
        let refreshScope: AutopilotScope | undefined;
        let failure: AutopilotError | undefined;
        const expectedRevision = action === "pause" ? displayedState?.revision : undefined;
        try {
          const next = await requestAutopilotUpdate(
            client,
            requestedScope,
            action,
            expectedRevision,
          );
          if (!isCurrentConnection()) return;
          validateResponse(requestedScope, next);
          const nextScope = { workspaceId, topicKey: next.topicKey };
          const resolvedAlias = !sameScope(requestedScope, nextScope);
          // If this card was remounted as a task while its message RPC was in flight, ask
          // the new card to read current server state instead of replaying an older response.
          if (resolvedAlias || !alive || requested !== revision) refreshScope = nextScope;
          if (!alive || !sameScope(scope, requestedScope)) return;
          adopt(next);
          if (requested === revision && (!resolvedAlias || observation.pushVersion === pushVersion))
            apply(next);
        } catch (error) {
          const operation = action === "pause" ? "pause" : "update";
          failure = autopilotError(operation, error, expectedRevision);
          if (expectedRevision !== undefined && !failure.accessDenied)
            refreshScope = requestedScope;
        } finally {
          finishMutation(requestedScope, action, failure, refreshScope);
        }
      },
    };
    syncPending();
    void refresh();
    return () => {
      alive = false;
      session.current = null;
      unsubscribe();
    };
  }, [canWriteNow, client, connection, enabled, isCurrentConnection, topicKey, workspaceId]);

  const refresh = useCallback(() => void session.current?.refresh(), []);
  const update = useCallback(
    (action: AutopilotAction, displayedState?: AutopilotState) =>
      void session.current?.update(action, displayedState),
    [],
  );
  return {
    state,
    pending,
    error: mutationError ?? readError,
    readFailed: Boolean(readError),
    reading,
    refresh,
    update,
  };
}

function autopilotStatus(state: AutopilotState, pending?: AutopilotAction) {
  if (state.pauseReason === "redline_gate") return "waitingApproval";
  if (pending === "pause" || state.pausePending) return "pausing";
  if (state.supported !== true) return "unsupported";
  if (state.status !== "paused") return state.status;
  return state.pauseReason === "autopilot_budget_exhausted" ? "budgetExhausted" : "paused";
}

const STATUS_VARIANT = {
  off: "muted",
  active: "success",
  pausing: "muted",
  paused: "warning",
  budgetExhausted: "warning",
  waitingApproval: "warning",
  unsupported: "muted",
} satisfies Record<ReturnType<typeof autopilotStatus>, StatusBadgeVariant>;

function autopilotStatusLabel(status: ReturnType<typeof autopilotStatus>, state: AutopilotState) {
  return status === "unsupported"
    ? autopilotUnavailableLabel(state.unavailableReason)
    : (`mainControlAutopilot.${status}` as const);
}

function autopilotScopeLabel(state: AutopilotState) {
  return state.inherited ? "mainControlAutopilot.inherited" : "mainControlAutopilot.topic";
}

function AutopilotControls({
  state,
  pending,
  readFailed,
  reading,
  pauseFailed,
  canWrite,
  refresh,
  update,
}: {
  state: AutopilotState;
  pending?: AutopilotAction;
  readFailed: boolean;
  reading: boolean;
  pauseFailed: boolean;
  canWrite: boolean;
  refresh: () => void;
  update: (action: AutopilotAction, displayedState?: AutopilotState) => void;
}) {
  const { t } = useTranslation();
  const setEnabled = useCallback(
    (enabled: boolean) => update(enabled ? "enable" : "disable"),
    [update],
  );
  const pause = useCallback(() => update("pause", state), [state, update]);
  const resume = useCallback(() => update("resume"), [update]);
  const inherit = useCallback(() => update("inherit"), [update]);

  const status = autopilotStatus(state, pending);
  const waiting = state.pauseReason === "redline_gate";
  const busy = pending !== undefined;
  const canStart = canWrite && canUpdate(state, "enable", readFailed);
  const showSwitch =
    canWrite && canUpdate(state, state.status === "off" ? "enable" : "disable", readFailed);
  const showBrake = canWrite && canUpdate(state, "pause", readFailed);
  const revisionedPause = state.revision !== undefined;
  const showResume =
    canWrite && state.status === "paused" && canUpdate(state, "resume", readFailed);
  const statusLabel = autopilotStatusLabel(status, state);
  const pauseLabel = t(
    state.pausePending || pauseFailed
      ? "mainControlAutopilot.retryPause"
      : "mainControlAutopilot.pause",
  );
  return (
    <>
      <View style={styles.group} accessibilityLiveRegion="polite">
        <StatusBadge size="xs" label={t(statusLabel)} variant={STATUS_VARIANT[status]} />
      </View>
      <View style={styles.group}>
        <Text style={styles.hint}>{t(autopilotScopeLabel(state))}</Text>
        {showSwitch ? (
          <Switch
            value={state.status !== "off"}
            disabled={busy}
            accessibilityLabel={t("mainControlAutopilot.topicSwitch")}
            onValueChange={setEnabled}
          />
        ) : null}
      </View>
      {waiting ? <Text style={styles.hint}>{t("mainControlAutopilot.reviewApproval")}</Text> : null}
      {showBrake ? (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || (revisionedPause && reading)}
          onPress={revisionedPause && readFailed ? refresh : pause}
        >
          {pauseLabel}
        </Button>
      ) : null}
      {showResume ? (
        <Button variant="outline" size="sm" disabled={busy} onPress={resume}>
          {t("mainControlAutopilot.resume")}
        </Button>
      ) : null}
      {canStart && state.topicKey && !state.inherited ? (
        <Button variant="ghost" size="sm" disabled={busy} onPress={inherit}>
          {t("mainControlAutopilot.inheritAction")}
        </Button>
      ) : null}
    </>
  );
}

function ConnectedAutopilot({
  client,
  connection,
  workspaceId,
  topicKey,
  controlAuthority,
  isCurrentConnection,
}: AutopilotProps & {
  client: DaemonClient;
  connection: string;
  isCurrentConnection: () => boolean;
}) {
  const { t } = useTranslation();
  const { canWrite, canWriteNow } = useAutopilotWriteAccess(
    client,
    connection,
    workspaceId,
    controlAuthority,
  );
  const { state, pending, error, readFailed, reading, refresh, update } = useAutopilot(
    client,
    connection,
    workspaceId,
    topicKey,
    isCurrentConnection,
    canWriteNow,
  );
  return (
    <View style={styles.row} testID="topic-autopilot">
      {state ? (
        <AutopilotControls
          state={state}
          pending={pending}
          readFailed={readFailed}
          reading={reading}
          pauseFailed={error?.operation === "pause"}
          canWrite={canWrite}
          refresh={refresh}
          update={update}
        />
      ) : null}
      {!state && !error ? (
        <Text style={styles.hint}>{t("mainControlAutopilot.loading")}</Text>
      ) : null}
      {error ? (
        <View style={styles.group} accessibilityLiveRegion="polite">
          <Text style={styles.hint}>{t(error.label)}</Text>
          {error.operation === "read" ? (
            <Button variant="ghost" size="sm" onPress={refresh}>
              {t("mainControlAutopilot.retry")}
            </Button>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function useAutopilotTopicTitles({
  serverId,
  workspaceId,
  mainAgentId,
}: {
  serverId: string;
  workspaceId: string;
  mainAgentId?: string | null;
}) {
  const { query: tasks } = useWorkspaceTasks(serverId, workspaceId, Boolean(mainAgentId));
  const { anchors } = useWorkspaceTopicEntries(serverId, workspaceId, mainAgentId ?? null);
  const timeline = useSessionStore((state) =>
    mainAgentId ? state.sessions[serverId]?.agentStreamTail.get(mainAgentId) : undefined,
  );

  const titles = new Map<string, string>();
  const setTitle = (key: string, text?: string) => {
    const title = text?.replace(/\s+/g, " ").trim();
    if (title) titles.set(key, title);
  };
  for (const item of timeline ?? []) {
    if (item.kind === "user_message" && item.messageId)
      setTitle(`msg:${item.messageId}`, item.text);
  }
  for (const anchor of anchors) {
    if (anchor.rootMessageId) setTitle(`msg:${anchor.rootMessageId}`, anchor.rootPromptText);
    setTitle(anchor.topicKey, anchor.title?.trim() || anchor.rootPromptText);
  }
  for (const task of tasks.data ?? []) setTitle(`task:${task.taskId}`, task.title);

  return titles;
}

const styles = StyleSheet.create((theme) => ({
  headerTouchTarget: {
    minWidth: 44,
    minHeight: 44,
  },
  stopMenuButton: {
    width: "auto",
    paddingHorizontal: theme.spacing[2],
  },
  stopMenuLabel: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    minWidth: 0,
    gap: theme.spacing[1],
  },
  headerLabel: {
    minWidth: 0,
    flexShrink: 1,
  },
  headerDetail: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[2],
    rowGap: theme.spacing[1],
    minHeight: 32,
  },
  group: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    maxWidth: "100%",
  },
  hint: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));

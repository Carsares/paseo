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
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Button } from "@/components/ui/button";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useWorkspaceTasks } from "@/composer/workspace-task-ledger/query";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceTopicEntries } from "@/topic-threads/queries";
import type { TopicControlObservation } from "@/agent-stream/topic-card/topic-control-observation";

type WriteAuthority = Pick<TopicControlObservation, "access" | "signal"> | null;

type AutopilotProps = AutopilotScope & {
  serverId: string;
  mainAgentId?: string;
  controlAuthority?: WriteAuthority;
  stopTitle?: string;
};

export function MainControlAutopilot({
  serverId,
  workspaceId,
  mainAgentId,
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
      mainAgentId={mainAgentId}
      topicKey={topicKey}
      controlAuthority={controlAuthority}
    />
  );
}

function AutopilotHost({
  serverId,
  workspaceId,
  mainAgentId,
  topicKey,
  controlAuthority,
  stopTitle,
}: AutopilotProps) {
  const { t } = useTranslation();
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
  if (connection === null || !client) {
    if (topicKey) return null;
    return (
      <View style={[styles.row, !topicKey && styles.workspaceRow]}>
        <Text style={styles.hint}>{t("mainControlAutopilot.offline")}</Text>
      </View>
    );
  }
  return (
    <ConnectedAutopilot
      key={connection}
      connection={connection}
      client={client}
      serverId={serverId}
      workspaceId={workspaceId}
      mainAgentId={mainAgentId}
      topicKey={topicKey}
      controlAuthority={controlAuthority}
      stopTitle={stopTitle}
      isCurrentConnection={isCurrentConnection}
    />
  );
}

interface AutopilotSession {
  refresh(): Promise<void>;
  update(action: AutopilotAction): Promise<void>;
}

type AutopilotOperation = "read" | "update" | "pause";
interface AutopilotError {
  operation: AutopilotOperation;
  label: ReturnType<typeof autopilotErrorLabel>;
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
  private writeDenied = false;
  pushVersion = 0;

  constructor(readonly connection: string) {}

  allowsWrite() {
    return !this.writeDenied;
  }

  setWriteDenied(denied: boolean) {
    if (this.writeDenied === denied) return;
    this.writeDenied = denied;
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

function canUpdate(
  state: AutopilotState,
  action: AutopilotAction,
  readFailed = false,
  stopOnly = false,
) {
  if (state.pausePending) return action === "pause";
  if (state.pauseReason === "redline_gate") return stopOnly && action === "pause";
  if (action === "pause") return state.status === "active";
  if (action === "disable") return state.status !== "off";
  if (action === "prepare") return !readFailed && !state.topicKey && state.canPrepare === true;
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

function autopilotErrorLabel(operation: AutopilotOperation, error: unknown) {
  if (error instanceof MainControlAutopilotRequestError) {
    return autopilotUnavailableLabel(error.reason);
  }
  if (operation === "read") return "mainControlAutopilot.readError";
  if (operation === "pause") return "mainControlAutopilot.pauseError";
  return error instanceof DaemonConnectionError
    ? "mainControlAutopilot.updateError"
    : "mainControlAutopilot.changeUnconfirmed";
}

function autopilotError(operation: AutopilotOperation, error: unknown): AutopilotError {
  return {
    operation,
    label: autopilotErrorLabel(operation, error),
    accessDenied:
      error instanceof MainControlAutopilotRequestError && error.reason === "access_denied",
  };
}

function useAutopilotWriteAccess(
  client: DaemonClient,
  connection: string,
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
    () => canWriteFromPermissions() && observation.allowsWrite(),
    [canWriteFromPermissions, observation],
  );
  const previousWriteGrant = useRef<boolean | undefined>(undefined);
  const [canWrite, setCanWrite] = useState(canWriteNow);
  const syncWriteGrant = useCallback(() => {
    const writable = canWriteFromPermissions();
    const restored = writable && previousWriteGrant.current === false;
    previousWriteGrant.current = writable;
    if (restored) observation.setWriteDenied(false);
    setCanWrite(canWriteNow());
  }, [canWriteFromPermissions, canWriteNow, observation]);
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
  topicKey: string | undefined,
  isCurrentConnection: () => boolean,
  canWriteNow: () => boolean,
  stopOnly: boolean,
) {
  const [state, setState] = useState<AutopilotState>();
  const [pending, setPending] = useState<AutopilotAction>();
  const [mutationError, setMutationError] = useState<AutopilotError>();
  const [readError, setReadError] = useState<AutopilotError>();
  const [topicStopKeys, setTopicStopKeys] = useState<AutopilotState["topicStopKeys"]>();
  const session = useRef<AutopilotSession>(null);

  useEffect(() => {
    const observation = observationFor(client, connection);
    let scope: AutopilotScope = { workspaceId, ...(topicKey ? { topicKey } : {}) };
    let alive = true;
    let latest: AutopilotState | undefined;
    let readFailed = false;
    // A push or a newer read supersedes requests that are still in flight.
    let revision = 0;
    let readId = 0;
    let stopKeysPushVersion = 0;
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
      const stopKeysVersion = stopKeysPushVersion;
      try {
        const next = await client.getMainControlAutopilot(requestedScope);
        if (!isCurrent() || read !== readId || !sameScope(scope, requestedScope)) return;
        validateResponse(requestedScope, next);
        if (!topicKey && stopKeysVersion === stopKeysPushVersion) {
          setTopicStopKeys(next.topicStopKeys);
        }
        const resolvedAlias = !sameScope(requestedScope, next);
        adopt(next);
        // A canonical push could have arrived before we knew which task this alias referred to.
        if (resolvedAlias && observation.pushVersion !== pushVersion) void refresh();
        else if (resolvedAlias || requested === revision) apply(next);
      } catch (error) {
        if (isCurrent() && requested === revision) {
          readFailed = true;
          const failure = autopilotError("read", error);
          if (failure.accessDenied) observation.setWriteDenied(true);
          setReadError(failure);
        }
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
        if (sameScope(event.scope, scope)) void refresh();
        return;
      }
      const next = event.state;
      if (next.workspaceId !== workspaceId || next.requestedTopicKey !== undefined) return;
      if (!topicKey && (next.topicStopKeys !== undefined || !next.topicKey)) {
        stopKeysPushVersion += 1;
        setTopicStopKeys(next.topicStopKeys);
      }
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
      if (failure?.accessDenied) observation.setWriteDenied(true);
      observation.emit({ kind: "mutation", scope: requestedScope, error: failure });
      if (refreshScope) observation.emit({ kind: "refresh", scope: refreshScope });
      if (action === "pause" && requestedScope.topicKey) {
        observation.emit({ kind: "refresh", scope: { workspaceId } });
      }
    };
    session.current = {
      refresh,
      async update(action) {
        const requestedScope = scope;
        const key = scopeKey(requestedScope);
        if (
          !isCurrent() ||
          !canWriteNow() ||
          observation.mutations.has(key) ||
          !latest ||
          !canUpdate(latest, action, readFailed, stopOnly)
        )
          return;
        observation.mutations.set(key, action);
        observation.emit({ kind: "mutation", scope: requestedScope });
        const requested = ++revision;
        const pushVersion = observation.pushVersion;
        const stopKeysVersion = stopKeysPushVersion;
        let nextScope: AutopilotScope | undefined;
        let needsRefresh = false;
        let failure: AutopilotError | undefined;
        try {
          const next = await client.updateMainControlAutopilot({ ...requestedScope, action });
          if (!isCurrentConnection()) return;
          validateResponse(requestedScope, next);
          nextScope = { workspaceId, topicKey: next.topicKey };
          const resolvedAlias = !sameScope(requestedScope, nextScope);
          // If this card was remounted as a task while its message RPC was in flight, ask
          // the new card to read current server state instead of replaying an older response.
          needsRefresh = resolvedAlias || !alive || requested !== revision;
          if (!alive || !sameScope(scope, requestedScope)) return;
          if (!topicKey && stopKeysVersion === stopKeysPushVersion) {
            setTopicStopKeys(next.topicStopKeys);
          }
          adopt(next);
          if (requested === revision && (!resolvedAlias || observation.pushVersion === pushVersion))
            apply(next);
        } catch (error) {
          const operation = action === "pause" ? "pause" : "update";
          failure = autopilotError(operation, error);
        } finally {
          finishMutation(requestedScope, action, failure, needsRefresh ? nextScope : undefined);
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
  }, [canWriteNow, client, connection, isCurrentConnection, stopOnly, topicKey, workspaceId]);

  const refresh = useCallback(() => void session.current?.refresh(), []);
  const update = useCallback((action: AutopilotAction) => void session.current?.update(action), []);
  return {
    state,
    topicStopKeys,
    pending,
    error: mutationError ?? readError,
    readFailed: Boolean(readError),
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
  if (!state.topicKey) return "mainControlAutopilot.workspace";
  return state.inherited ? "mainControlAutopilot.inherited" : "mainControlAutopilot.topic";
}

function AutopilotControls({
  state,
  pending,
  readFailed,
  pauseFailed,
  canWrite,
  stopOnly,
  update,
}: {
  state: AutopilotState;
  pending?: AutopilotAction;
  readFailed: boolean;
  pauseFailed: boolean;
  canWrite: boolean;
  stopOnly: boolean;
  update: (action: AutopilotAction) => void;
}) {
  const { t } = useTranslation();
  const setEnabled = useCallback(
    (enabled: boolean) => update(enabled ? "enable" : "disable"),
    [update],
  );
  const pause = useCallback(() => update("pause"), [update]);
  const resume = useCallback(() => update("resume"), [update]);
  const inherit = useCallback(() => update("inherit"), [update]);
  const prepare = useCallback(() => update("prepare"), [update]);

  const status = autopilotStatus(state, pending);
  const waiting = state.pauseReason === "redline_gate";
  const busy = pending !== undefined;
  const canChange = canWrite && !stopOnly;
  const canStart = canChange && canUpdate(state, "enable", readFailed);
  const showSwitch =
    canChange && canUpdate(state, state.status === "off" ? "enable" : "disable", readFailed);
  const showBrake = canWrite && canUpdate(state, "pause", readFailed, stopOnly);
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
      {!stopOnly ? (
        <View style={styles.group}>
          <Text style={styles.hint}>{t(autopilotScopeLabel(state))}</Text>
          {showSwitch ? (
            <Switch
              value={state.status !== "off"}
              disabled={busy}
              accessibilityLabel={t(
                state.topicKey
                  ? "mainControlAutopilot.topicSwitch"
                  : "mainControlAutopilot.workspaceSwitch",
              )}
              onValueChange={setEnabled}
            />
          ) : null}
        </View>
      ) : null}
      {waiting ? <Text style={styles.hint}>{t("mainControlAutopilot.reviewApproval")}</Text> : null}
      {canChange && canUpdate(state, "prepare", readFailed) ? (
        <Button variant="outline" size="sm" disabled={busy} onPress={prepare}>
          {t("mainControlAutopilot.prepare")}
        </Button>
      ) : null}
      {showBrake ? (
        <Button variant="outline" size="sm" disabled={busy} onPress={pause}>
          {pauseLabel}
        </Button>
      ) : null}
      {canStart && state.status === "paused" ? (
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
  serverId,
  client,
  connection,
  workspaceId,
  mainAgentId,
  topicKey,
  controlAuthority,
  stopTitle,
  isCurrentConnection,
}: AutopilotProps & {
  client: DaemonClient;
  connection: string;
  isCurrentConnection: () => boolean;
}) {
  const { t } = useTranslation();
  const stopOnly = stopTitle !== undefined;
  const { canWrite, canWriteNow } = useAutopilotWriteAccess(client, connection, controlAuthority);
  const { state, topicStopKeys, pending, error, readFailed, refresh, update } = useAutopilot(
    client,
    connection,
    workspaceId,
    topicKey,
    isCurrentConnection,
    canWriteNow,
    stopOnly,
  );
  let testID = topicKey ? "topic-autopilot" : "workspace-autopilot";
  if (stopOnly) testID = `autopilot-topic-stop-${topicKey}`;
  return (
    <View style={[styles.row, !topicKey && styles.workspaceRow]} testID={testID}>
      {stopTitle !== undefined ? (
        <Text style={styles.stopTitle} numberOfLines={1}>
          {stopTitle}
        </Text>
      ) : null}
      {state ? (
        <AutopilotControls
          state={state}
          pending={pending}
          readFailed={readFailed}
          pauseFailed={error?.operation === "pause"}
          canWrite={canWrite}
          stopOnly={stopOnly}
          update={update}
        />
      ) : null}
      {topicStopKeys?.length ? (
        <AutopilotTopicStops
          serverId={serverId}
          workspaceId={workspaceId}
          mainAgentId={mainAgentId}
          topicKeys={topicStopKeys}
          controlAuthority={controlAuthority}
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

function AutopilotTopicStops({
  serverId,
  workspaceId,
  mainAgentId,
  topicKeys,
  controlAuthority,
}: AutopilotProps & { topicKeys: string[] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  return (
    <View style={styles.stopList}>
      <Button
        variant="outline"
        size="sm"
        onPress={toggle}
        accessibilityState={accessibilityState}
        testID="autopilot-topic-stops"
      >
        {t("mainControlAutopilot.topicStops", { count: topicKeys.length })}
      </Button>
      {expanded ? (
        <AutopilotTopicStopRows
          serverId={serverId}
          workspaceId={workspaceId}
          mainAgentId={mainAgentId}
          topicKeys={topicKeys}
          controlAuthority={controlAuthority}
        />
      ) : null}
    </View>
  );
}

function AutopilotTopicStopRows({
  serverId,
  workspaceId,
  mainAgentId,
  topicKeys,
  controlAuthority,
}: AutopilotProps & { topicKeys: string[] }) {
  const { t } = useTranslation();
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

  return (
    <ScrollView style={styles.stopRows} keyboardShouldPersistTaps="handled">
      {topicKeys.map((topicKey, index) => (
        <AutopilotHost
          key={topicKey}
          serverId={serverId}
          workspaceId={workspaceId}
          topicKey={topicKey}
          stopTitle={
            titles.get(topicKey) ?? t("mainControlAutopilot.untitledTopic", { number: index + 1 })
          }
          controlAuthority={controlAuthority}
        />
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.spacing[2],
    rowGap: theme.spacing[1],
    minHeight: 32,
  },
  workspaceRow: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
    backgroundColor: theme.colors.surface0,
    borderBottomColor: theme.colors.border,
    borderBottomWidth: theme.borderWidth[1],
    flexShrink: 0,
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
  stopList: {
    flexBasis: "100%",
    alignItems: "flex-start",
    rowGap: theme.spacing[1],
  },
  stopRows: {
    alignSelf: "stretch",
    maxHeight: 180,
  },
  stopTitle: {
    flexBasis: "100%",
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
}));

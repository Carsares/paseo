import type {
  MainControlAutopilotAction as AutopilotAction,
  MainControlAutopilotScope as AutopilotScope,
  MainControlAutopilotState as AutopilotState,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Button } from "@/components/ui/button";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useHostFeature } from "@/runtime/host-features";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

export function MainControlAutopilot({
  serverId,
  workspaceId,
  topicKey,
}: AutopilotScope & { serverId: string }) {
  const supported = useHostFeature(serverId, "mainControlAutopilot");
  const active = useRetainedPanelActive();
  if (!supported || !active) return null;
  return (
    <AutopilotHost
      key={JSON.stringify([serverId, workspaceId, topicKey])}
      serverId={serverId}
      workspaceId={workspaceId}
      topicKey={topicKey}
    />
  );
}

function AutopilotHost({ serverId, workspaceId, topicKey }: AutopilotScope & { serverId: string }) {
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
      workspaceId={workspaceId}
      topicKey={topicKey}
      isCurrentConnection={isCurrentConnection}
    />
  );
}

interface AutopilotSession {
  refresh(): Promise<void>;
  update(action: AutopilotAction): Promise<void>;
}

type AutopilotError = "read" | "update" | "pause";
type ObservationEvent =
  | { kind: "push"; state: AutopilotState }
  | { kind: "mutation"; scope: AutopilotScope; error?: AutopilotError }
  | { kind: "refresh"; scope: AutopilotScope };

class AutopilotObservation {
  private listeners = new Set<(event: ObservationEvent) => void>();
  private unsubscribe?: () => void;
  readonly mutations = new Map<string, AutopilotAction>();
  pushVersion = 0;

  constructor(readonly connection: string) {}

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

function canUpdate(state: AutopilotState, action: AutopilotAction) {
  if (state.pauseReason === "redline_gate") return false;
  if (state.pausePending) return action === "pause";
  return state.supported !== false;
}

function useAutopilot(
  client: DaemonClient,
  connection: string,
  workspaceId: string,
  topicKey: string | undefined,
  isCurrentConnection: () => boolean,
) {
  const [state, setState] = useState<AutopilotState>();
  const [pending, setPending] = useState<AutopilotAction>();
  const [error, setError] = useState<AutopilotError>();
  const session = useRef<AutopilotSession>(null);

  useEffect(() => {
    const observation = observationFor(client, connection);
    let scope: AutopilotScope = { workspaceId, ...(topicKey ? { topicKey } : {}) };
    let alive = true;
    let latest: AutopilotState | undefined;
    // A push or a newer read supersedes requests that are still in flight.
    let revision = 0;
    let readId = 0;
    const isCurrent = () => alive && isCurrentConnection();
    const apply = (next: AutopilotState) => {
      latest = next;
      setState(next);
      setError((previous) => {
        if (previous === "read") return undefined;
        if (previous === "pause" && next.status === "paused" && !next.pausePending)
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
      setError((previous) => (previous === "read" ? undefined : previous));
      try {
        const next = await client.getMainControlAutopilot(requestedScope);
        if (!isCurrent() || read !== readId || !sameScope(scope, requestedScope)) return;
        validateResponse(requestedScope, next);
        const resolvedAlias = !sameScope(requestedScope, next);
        adopt(next);
        // A canonical push could have arrived before we knew which task this alias referred to.
        if (resolvedAlias && observation.pushVersion !== pushVersion) void refresh();
        else if (resolvedAlias || requested === revision) apply(next);
      } catch {
        if (isCurrent() && requested === revision) {
          setError((previous) => previous ?? "read");
        }
      }
    };
    const unsubscribe = observation.observe(client, (event) => {
      if (!isCurrent()) return;
      if (event.kind === "mutation") {
        if (!sameScope(event.scope, scope)) return;
        syncPending();
        if (event.error || observation.mutations.has(scopeKey(scope))) setError(event.error);
        return;
      }
      if (event.kind === "refresh") {
        if (sameScope(event.scope, scope)) void refresh();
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
    session.current = {
      refresh,
      async update(action) {
        const requestedScope = scope;
        const key = scopeKey(requestedScope);
        if (!isCurrent() || observation.mutations.has(key) || !latest || !canUpdate(latest, action))
          return;
        observation.mutations.set(key, action);
        observation.emit({ kind: "mutation", scope: requestedScope });
        const requested = ++revision;
        const pushVersion = observation.pushVersion;
        setError(undefined);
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
          adopt(next);
          if (requested === revision && (!resolvedAlias || observation.pushVersion === pushVersion))
            apply(next);
        } catch {
          failure = action === "pause" ? "pause" : "update";
        } finally {
          observation.mutations.delete(key);
          if (isCurrentConnection()) {
            observation.emit({ kind: "mutation", scope: requestedScope, error: failure });
            if (needsRefresh && nextScope) observation.emit({ kind: "refresh", scope: nextScope });
          }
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
  }, [client, connection, isCurrentConnection, topicKey, workspaceId]);

  const refresh = useCallback(() => void session.current?.refresh(), []);
  const update = useCallback((action: AutopilotAction) => void session.current?.update(action), []);
  return {
    state,
    pending,
    error,
    refresh,
    update,
  };
}

function autopilotStatus(state: AutopilotState, pending?: AutopilotAction) {
  if (state.pauseReason === "redline_gate") return "waitingApproval";
  if (pending === "pause" || state.pausePending) return "pausing";
  if (state.supported === false) return "unsupported";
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

function AutopilotControls({
  state,
  pending,
  pauseFailed,
  update,
}: {
  state: AutopilotState;
  pending?: AutopilotAction;
  pauseFailed: boolean;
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

  const status = autopilotStatus(state, pending);
  const waiting = state.pauseReason === "redline_gate";
  const busy = pending !== undefined;
  const canChangePolicy = !waiting && !state.pausePending && state.supported !== false;
  const showBrake = canUpdate(state, "pause") && (state.pausePending || state.status === "active");
  const pauseLabel = t(
    state.pausePending || pauseFailed
      ? "mainControlAutopilot.retryPause"
      : "mainControlAutopilot.pause",
  );
  let scopeLabel = t("mainControlAutopilot.workspace");
  if (state.topicKey) {
    scopeLabel = t(
      state.inherited ? "mainControlAutopilot.inherited" : "mainControlAutopilot.topic",
    );
  }
  return (
    <>
      <View style={styles.group} accessibilityLiveRegion="polite">
        <StatusBadge
          size="xs"
          label={t(`mainControlAutopilot.${status}`)}
          variant={STATUS_VARIANT[status]}
        />
      </View>
      <View style={styles.group}>
        <Text style={styles.hint}>{scopeLabel}</Text>
        {canChangePolicy ? (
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
      {waiting ? <Text style={styles.hint}>{t("mainControlAutopilot.reviewApproval")}</Text> : null}
      {showBrake ? (
        <Button variant="outline" size="sm" disabled={busy} onPress={pause}>
          {pauseLabel}
        </Button>
      ) : null}
      {status === "paused" || status === "budgetExhausted" ? (
        <Button variant="outline" size="sm" disabled={busy} onPress={resume}>
          {t("mainControlAutopilot.resume")}
        </Button>
      ) : null}
      {canChangePolicy && state.topicKey && !state.inherited ? (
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
  isCurrentConnection,
}: AutopilotScope & {
  client: DaemonClient;
  connection: string;
  isCurrentConnection: () => boolean;
}) {
  const { t } = useTranslation();
  const { state, pending, error, refresh, update } = useAutopilot(
    client,
    connection,
    workspaceId,
    topicKey,
    isCurrentConnection,
  );
  return (
    <View
      style={[styles.row, !topicKey && styles.workspaceRow]}
      testID={topicKey ? "topic-autopilot" : "workspace-autopilot"}
    >
      {state ? (
        <AutopilotControls
          state={state}
          pending={pending}
          pauseFailed={error === "pause"}
          update={update}
        />
      ) : null}
      {!state && error !== "read" ? (
        <Text style={styles.hint}>{t("mainControlAutopilot.loading")}</Text>
      ) : null}
      {error ? (
        <View style={styles.group} accessibilityLiveRegion="polite">
          <Text style={styles.hint}>{t(ERROR_LABEL[error])}</Text>
          {error === "read" ? (
            <Button variant="ghost" size="sm" onPress={refresh}>
              {t("mainControlAutopilot.retry")}
            </Button>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const ERROR_LABEL = {
  read: "mainControlAutopilot.readError",
  update: "mainControlAutopilot.updateError",
  pause: "mainControlAutopilot.pauseError",
} as const satisfies Record<AutopilotError, string>;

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
}));

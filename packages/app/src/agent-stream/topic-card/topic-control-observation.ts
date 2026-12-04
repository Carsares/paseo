import { sameTopicTurn } from "./topic-control-actions";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { TopicControlSnapshot, TopicControlView } from "@getpaseo/protocol/topic-control";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

type Scope = Pick<TopicControlSnapshot, "workspaceId" | "mainAgentId">;
type Watermark = Pick<TopicControlSnapshot, "snapshotEpoch" | "revision">;
type Client = Pick<DaemonClient, "subscribeWorkspaceTopicControl" | "listWorkspaceTopicControl">;
type Access = "none" | "read_only" | "write";
type Topics = ReadonlyMap<string, TopicControlView>;
export type UnlocatedPermission = NonNullable<TopicControlSnapshot["unlocatedPermissions"]>[number];
export type WatchUnlocatedPermission = (
  permission: UnlocatedPermission,
  onStatus: (status: "verified" | "checking" | "invalid") => void,
) => (() => void) | undefined;
const NO_UNLOCATED_PERMISSIONS: readonly UnlocatedPermission[] = [];
const UNLOCATED_PERMISSIONS_REFRESH = "scope:unlocated-permissions";
export const TOPIC_CONTROL_REFRESH_COALESCE_MS = 300;

export function originalPermissionKey(permission: UnlocatedPermission) {
  return JSON.stringify([
    permission.targetServerId,
    permission.targetAgentId,
    permission.sourceRequestId,
  ]);
}

export interface TopicControlObservation {
  topics: Topics | null;
  unlocatedPermissions?: readonly UnlocatedPermission[];
  access: Access;
  pending: ReadonlySet<string>;
  signal: AbortSignal;
  transportFailed?: true;
  isCurrentTopic?: (topicKey: string) => boolean;
  watchUnlocatedPermission?: WatchUnlocatedPermission;
  watchLocatedPermission?: WatchUnlocatedPermission;
}

function readAccessChange(change: unknown): Access | undefined {
  if (
    !change ||
    typeof change !== "object" ||
    !("kind" in change) ||
    change.kind !== "access_changed" ||
    !("access" in change)
  )
    return;
  const access = change.access;
  if (access === "none" || access === "read_only" || access === "write") return access;
}

function readOnlyProjection(view: TopicControlView): TopicControlView {
  return {
    ...view,
    permissions: view.permissions.filter(({ visibility }) => visibility === "status_only"),
    inputs: [],
  };
}

function isCurrentSnapshot(
  snapshot: TopicControlSnapshot,
  scope: Scope,
  expected: Watermark,
  revision?: number,
) {
  return (
    snapshot.workspaceId === scope.workspaceId &&
    snapshot.mainAgentId === scope.mainAgentId &&
    snapshot.snapshotEpoch === expected.snapshotEpoch &&
    snapshot.revision >= expected.revision &&
    (revision === undefined || snapshot.revision === revision)
  );
}

interface TopicControlSubscriber {
  active: boolean;
  authority: AbortController;
  publish: (observation: TopicControlObservation) => void;
}

interface SharedTopicControlObserver {
  attach: (publish: (observation: TopicControlObservation) => void) => {
    refresh: () => void;
    stop: () => void;
  };
}

const sharedObserversByClient = new WeakMap<Client, Map<string, SharedTopicControlObserver>>();
const listRequestsByClient = new WeakMap<Client, Map<string, Promise<void>>>();

function scopeMapKey(scope: Scope): string {
  return JSON.stringify([scope.workspaceId, scope.mainAgentId]);
}

async function listTopicControlPage(
  client: Client,
  scope: Scope,
  cursor: string | undefined,
  signal: AbortSignal,
) {
  let requests = listRequestsByClient.get(client);
  if (!requests) {
    requests = new Map();
    listRequestsByClient.set(client, requests);
  }
  const key = scopeMapKey(scope);
  // The SDK owns the request timeout. An observer can stop before its request settles.
  for (let previous = requests.get(key); previous; previous = requests.get(key)) {
    await previous;
  }
  signal.throwIfAborted();
  const request = Promise.withResolvers<void>();
  requests.set(key, request.promise);
  try {
    return await client.listWorkspaceTopicControl({ ...scope, cursor });
  } finally {
    requests.delete(key);
    request.resolve();
  }
}

function createSharedTopicControlObserver(
  client: Client,
  scope: Scope,
  onDispose: () => void,
): SharedTopicControlObserver {
  let current: (Watermark & { subscriptionId: string }) | null = null;
  let access: Access = "none";
  let stopped = false;
  let hasEmitted = false;
  let topics: Topics | null = null;
  let unlocatedPermissions = NO_UNLOCATED_PERMISSIONS;
  const pending = new Set<string>();
  const dirtyDuringInFlight = new Set<string>();
  const subscribers = new Set<TopicControlSubscriber>();
  const permissionWatchers = new Set<{
    key: string;
    scope: "unlocated" | "located";
    onStatus: Parameters<WatchUnlocatedPermission>[1];
  }>();
  let permissionsPending = false;
  let permissionsDirtyDuringInFlight = false;
  let listedRevision: number | undefined;
  let transportFailed = false;
  let refreshGeneration = 0;
  let inFlight: { generation: number; controller: AbortController } | null = null;
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let followUpPending = false;
  let followUpImmediate = false;

  const hasUnlocatedPermission = (key: string) =>
    unlocatedPermissions.some((permission) => originalPermissionKey(permission) === key) &&
    ![...(topics?.values() ?? [])].some((topic) =>
      topic.permissions.some(
        ({ turn, sourceRequestId }) => originalPermissionKey({ ...turn, sourceRequestId }) === key,
      ),
    );

  const hasLocatedPendingPermission = (key: string) =>
    [...(topics?.values() ?? [])].some((topic) =>
      topicPermissions(topic).some(
        (permission) =>
          permission.state === "pending" &&
          originalPermissionKey({
            ...permission.turn,
            sourceRequestId: permission.sourceRequestId,
          }) === key,
      ),
    );

  const createWatchUnlocatedPermission =
    (subscriber: TopicControlSubscriber): WatchUnlocatedPermission =>
    (permission, onStatus) => {
      const key = originalPermissionKey(permission);
      if (
        !subscriber.active ||
        stopped ||
        access !== "write" ||
        permissionsPending ||
        !hasUnlocatedPermission(key)
      )
        return;
      const watcher = { key, scope: "unlocated" as const, onStatus };
      permissionWatchers.add(watcher);
      // The destination can outlive the topic pane. Keep this exact source observed until it closes.
      return () => {
        permissionWatchers.delete(watcher);
        stopIfUnused();
      };
    };

  const createWatchLocatedPermission =
    (subscriber: TopicControlSubscriber): WatchUnlocatedPermission =>
    (permission, onStatus) => {
      const key = originalPermissionKey(permission);
      if (
        !subscriber.active ||
        stopped ||
        access !== "write" ||
        permissionsPending ||
        !hasLocatedPendingPermission(key)
      )
        return;
      const watcher = { key, scope: "located" as const, onStatus };
      permissionWatchers.add(watcher);
      return () => {
        permissionWatchers.delete(watcher);
        stopIfUnused();
      };
    };

  const emitToSubscriber = (subscriber: TopicControlSubscriber) => {
    if (!subscriber.active || stopped) return;
    const { signal } = subscriber.authority;
    subscriber.publish({
      topics,
      unlocatedPermissions,
      access,
      pending: new Set(pending),
      signal,
      ...(transportFailed ? { transportFailed: true } : {}),
      isCurrentTopic: (topicKey) =>
        !signal.aborted && Boolean(topics?.has(topicKey)) && !pending.has(topicKey),
      watchUnlocatedPermission: createWatchUnlocatedPermission(subscriber),
      watchLocatedPermission: createWatchLocatedPermission(subscriber),
    });
  };

  const emit = () => {
    hasEmitted = true;
    for (const subscriber of Array.from(subscribers)) {
      emitToSubscriber(subscriber);
    }
    for (const { key, scope: watcherScope, onStatus } of Array.from(permissionWatchers)) {
      const stillPresent =
        watcherScope === "unlocated"
          ? hasUnlocatedPermission(key)
          : hasLocatedPendingPermission(key);
      if (access !== "write" || !stillPresent) onStatus("invalid");
      else onStatus(permissionsPending ? "checking" : "verified");
    }
  };

  const clearCoalesceTimer = () => {
    if (coalesceTimer !== null) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
  };

  const cancelRefreshWork = () => {
    refreshGeneration += 1;
    clearCoalesceTimer();
    followUpPending = false;
    followUpImmediate = false;
    dirtyDuringInFlight.clear();
    permissionsDirtyDuringInFlight = false;
    inFlight?.controller.abort();
    inFlight = null;
  };

  const rotateSubscriberAuthorities = () => {
    for (const subscriber of subscribers) {
      subscriber.authority.abort();
      subscriber.authority = new AbortController();
    }
  };

  const reset = (next: Access) => {
    cancelRefreshWork();
    rotateSubscriberAuthorities();
    access = next;
    topics = null;
    unlocatedPermissions = NO_UNLOCATED_PERMISSIONS;
    permissionsPending = false;
    listedRevision = undefined;
    pending.clear();
    emit();
  };

  const transportFailure = (_error: DaemonConnectionError) => {
    if (stopped) return;
    transportFailed = true;
    current = null;
    reset("none");
  };

  const startRefresh = () => {
    if (stopped || !current || access === "none" || inFlight) return;
    const generation = ++refreshGeneration;
    const controller = new AbortController();
    const { signal } = controller;
    const expected: Watermark = {
      snapshotEpoch: current.snapshotEpoch,
      revision: current.revision,
    };
    const expectedSubscriptionId = current.subscriptionId;
    dirtyDuringInFlight.clear();
    permissionsDirtyDuringInFlight = false;
    inFlight = { generation, controller };

    const isStillCurrentRun = () =>
      !stopped &&
      !signal.aborted &&
      inFlight?.generation === generation &&
      current !== null &&
      current.subscriptionId === expectedSubscriptionId &&
      current.snapshotEpoch === expected.snapshotEpoch;

    const finishInFlightAndDrainFollowUp = () => {
      if (inFlight?.generation !== generation) return;
      inFlight = null;
      if (stopped || !current || access === "none") {
        clearCoalesceTimer();
        followUpPending = false;
        followUpImmediate = false;
        return;
      }
      if (followUpPending && (followUpImmediate || coalesceTimer === null)) {
        clearCoalesceTimer();
        followUpPending = false;
        followUpImmediate = false;
        startRefresh();
      }
    };

    const collectSnapshotPage = (
      snapshot: TopicControlSnapshot,
      next: Map<string, TopicControlView>,
      nextUnlocated: Map<string, UnlocatedPermission>,
    ) => {
      for (const permission of snapshot.unlocatedPermissions ?? []) {
        nextUnlocated.set(originalPermissionKey(permission), permission);
      }
      for (const topic of snapshot.topics) {
        const address = topic.scope;
        if (
          address.workspaceId === scope.workspaceId &&
          address.mainAgentId === scope.mainAgentId &&
          address.topicKey !== "*"
        ) {
          next.set(address.topicKey, access === "read_only" ? readOnlyProjection(topic) : topic);
        }
      }
    };

    const commitListedSnapshot = (
      revision: number,
      next: Map<string, TopicControlView>,
      nextUnlocated: Map<string, UnlocatedPermission>,
    ) => {
      if (current && revision > current.revision) current.revision = revision;
      listedRevision = revision;
      topics = next;
      unlocatedPermissions = [...nextUnlocated.values()];
      const hasUnsettledFollowUp = followUpPending;
      permissionsPending = hasUnsettledFollowUp && permissionsDirtyDuringInFlight;
      pending.clear();
      if (hasUnsettledFollowUp) {
        for (const key of dirtyDuringInFlight) pending.add(key);
      }
      transportFailed = false;
      emit();
      finishInFlightAndDrainFollowUp();
    };

    const runSingleAttempt = async (): Promise<"completed" | "retry" | "abort"> => {
      let cursor: string | undefined;
      let revision: number | undefined;
      const visited = new Set<string>();
      const next = new Map<string, TopicControlView>();
      const nextUnlocated = new Map<string, UnlocatedPermission>();
      do {
        const { result } = await listTopicControlPage(client, scope, cursor, signal);
        if (!isStillCurrentRun()) return "abort";
        if (result.status === "stale_cursor") {
          permissionsPending = true;
          emit();
          return "retry";
        }
        if (result.status !== "ok") {
          transportFailed = false;
          reset("none");
          return "abort";
        }
        const snapshot = result.snapshot;
        if (!isCurrentSnapshot(snapshot, scope, expected, revision)) return "retry";
        collectSnapshotPage(snapshot, next, nextUnlocated);
        revision = snapshot.revision;
        cursor = snapshot.nextCursor ?? undefined;
        if (!cursor) {
          commitListedSnapshot(revision, next, nextUnlocated);
          return "completed";
        }
        if (visited.has(cursor)) return "retry";
        visited.add(cursor);
      } while (cursor);
      return "retry";
    };

    void (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!isStillCurrentRun()) return;
        const outcome = await runSingleAttempt();
        if (outcome !== "retry") return;
      }
      if (!isStillCurrentRun()) return;
      const shouldFollowUp = followUpPending;
      const nextAccess = access;
      reset(nextAccess);
      if (
        shouldFollowUp &&
        !stopped &&
        !inFlight &&
        current !== null &&
        current.subscriptionId === expectedSubscriptionId &&
        current.snapshotEpoch === expected.snapshotEpoch &&
        access === nextAccess
      ) {
        scheduleRefresh("coalesced");
      }
    })().catch((error: unknown) => {
      if (!isStillCurrentRun()) return;
      if (error instanceof DaemonConnectionError) {
        // The snapshot RPC can time out while the subscription is still valid.
        const hasNewerUpdate = current !== null && current.revision > expected.revision;
        transportFailed = true;
        reset(access);
        if (hasNewerUpdate) scheduleRefresh("coalesced");
      } else {
        reset("none");
      }
    });
  };

  const armCoalesceTimer = () => {
    if (coalesceTimer !== null) return;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      if (stopped || !current || access === "none") return;
      if (inFlight) {
        followUpImmediate = true;
        return;
      }
      if (followUpPending) {
        followUpPending = false;
        followUpImmediate = false;
        startRefresh();
      }
    }, TOPIC_CONTROL_REFRESH_COALESCE_MS);
  };

  const scheduleRefresh = (mode: "immediate" | "coalesced") => {
    if (stopped || !current || access === "none") return;
    if (inFlight) {
      followUpPending = true;
      if (mode === "immediate") {
        followUpImmediate = true;
        clearCoalesceTimer();
      } else if (!followUpImmediate) {
        armCoalesceTimer();
      }
      return;
    }
    if (mode === "immediate") {
      clearCoalesceTimer();
      followUpPending = false;
      followUpImmediate = false;
      startRefresh();
      return;
    }
    followUpPending = true;
    armCoalesceTimer();
  };

  const updateAccess = (change: unknown) => {
    const next = readAccessChange(change);
    // Recovery from no read access needs a new SDK acknowledgement.
    if (next === "none") {
      transportFailed = false;
      reset("none");
    } else if (next && access !== "none" && next !== access) {
      reset(next);
      scheduleRefresh("immediate");
    }
  };

  const isCurrentUpdateScope = (update: {
    subscriptionId: string;
    workspaceId: string;
    mainAgentId: string;
    snapshotEpoch: string;
  }) =>
    current !== null &&
    update.subscriptionId === current.subscriptionId &&
    update.workspaceId === scope.workspaceId &&
    update.mainAgentId === scope.mainAgentId &&
    update.snapshotEpoch === current.snapshotEpoch;

  let subscription: ReturnType<Client["subscribeWorkspaceTopicControl"]> | null = null;
  let unsubscribe: (() => void) | null = null;

  const ensureSubscribed = () => {
    if (subscription || stopped) return;
    subscription = client.subscribeWorkspaceTopicControl(scope, {
      onTransportFailure: transportFailure,
    });
    unsubscribe = subscription.subscribe({
      snapshot(ack) {
        if (
          stopped ||
          !ack.active ||
          ack.workspaceId !== scope.workspaceId ||
          ack.mainAgentId !== scope.mainAgentId
        )
          return;
        current = { ...ack };
        // COMPAT(topicControlAckAccess): added in v0.18.0, remove after 2027-06-01.
        reset(ack.access ?? "read_only");
        scheduleRefresh("immediate");
      },
      update(message) {
        if (stopped || message.type !== "workspace.topic.control.updated" || !current) return;
        const update = message.payload;
        if (!isCurrentUpdateScope(update)) return;
        if (update.topicKey === "*") {
          updateAccess(update.change);
          return;
        }
        if (access === "none") return;
        const permissionRefresh =
          update.topicKey === UNLOCATED_PERMISSIONS_REFRESH &&
          update.revision > (listedRevision ?? -1);
        if (permissionRefresh) permissionsPending = true;
        if (update.revision <= current.revision) {
          if (permissionRefresh) emit();
          return;
        }
        current.revision = update.revision;
        pending.add(update.topicKey);
        if (inFlight) {
          dirtyDuringInFlight.add(update.topicKey);
          if (permissionRefresh) permissionsDirtyDuringInFlight = true;
        }
        if (update.change.kind === "removed" && topics?.has(update.topicKey)) {
          const remaining = new Map(topics);
          remaining.delete(update.topicKey);
          topics = remaining;
        }
        emit();
        // Active permission watchers hide the open dialog while checking; verify immediately instead of adding 300ms latency.
        scheduleRefresh(
          permissionRefresh && permissionWatchers.size > 0 ? "immediate" : "coalesced",
        );
      },
      error(error) {
        if (stopped) return;
        if (error instanceof DaemonConnectionError) {
          transportFailure(error);
          return;
        }
        current = null;
        transportFailed = false;
        reset("none");
      },
    });
    void subscription.ready.catch(() => {});
  };

  function stopIfUnused() {
    if (stopped || subscribers.size || permissionWatchers.size) return;
    stopped = true;
    cancelRefreshWork();
    current = null;
    onDispose();
    unsubscribe?.();
    unsubscribe = null;
    const activeSubscription = subscription;
    subscription = null;
    if (activeSubscription) {
      void activeSubscription.release().catch(() => {});
    }
  }

  return {
    attach(publish) {
      const subscriber: TopicControlSubscriber = {
        active: true,
        authority: new AbortController(),
        publish,
      };
      subscribers.add(subscriber);
      if (!subscription) {
        ensureSubscribed();
      } else if (hasEmitted) {
        emitToSubscriber(subscriber);
      }
      return {
        refresh() {
          if (!subscriber.active || stopped || !current || access === "none") return;
          for (const key of topics?.keys() ?? []) {
            pending.add(key);
            if (inFlight) dirtyDuringInFlight.add(key);
          }
          emit();
          scheduleRefresh("immediate");
        },
        stop() {
          if (!subscriber.active) return;
          subscriber.active = false;
          subscriber.authority.abort();
          subscribers.delete(subscriber);
          stopIfUnused();
        },
      };
    },
  };
}

export function observeTopicControl(
  client: Client,
  scope: Scope,
  publish: (observation: TopicControlObservation) => void,
) {
  let byScope = sharedObserversByClient.get(client);
  if (!byScope) {
    byScope = new Map();
    sharedObserversByClient.set(client, byScope);
  }
  const key = scopeMapKey(scope);
  let shared = byScope.get(key);
  if (!shared) {
    const scopeMap = byScope;
    const created = createSharedTopicControlObserver(client, scope, () => {
      if (scopeMap.get(key) === created) {
        scopeMap.delete(key);
      }
    });
    shared = created;
    scopeMap.set(key, shared);
  }
  return shared.attach(publish);
}

export function useTopicControlObservation(
  client: Client | null,
  workspaceId: string,
  mainAgentId: string,
  active: boolean,
) {
  const source = useMemo(
    () => (client && active ? { client, workspaceId, mainAgentId } : null),
    [active, client, workspaceId, mainAgentId],
  );
  const [snapshot, setSnapshot] = useState<{
    source: NonNullable<typeof source>;
    view: TopicControlObservation;
  } | null>(null);
  const observation = useRef<{ source: typeof source; refresh: () => void } | null>(null);
  const retainedWatch = useRef<{
    client: Client;
    workspaceId: string;
    mainAgentId: string;
    invalidate: () => void;
  } | null>(null);

  useLayoutEffect(() => {
    const previous = retainedWatch.current;
    if (
      previous &&
      (previous.client !== client ||
        previous.workspaceId !== workspaceId ||
        previous.mainAgentId !== mainAgentId)
    ) {
      previous.invalidate();
      retainedWatch.current = null;
    }
  }, [client, workspaceId, mainAgentId]);

  useLayoutEffect(() => {
    if (!source) return;
    let activeEffect = true;
    const watcher = observeTopicControl(
      source.client,
      { workspaceId: source.workspaceId, mainAgentId: source.mainAgentId },
      (view) => {
        if (!activeEffect) return;
        setSnapshot({
          source,
          view: {
            ...view,
            watchUnlocatedPermission(permission, onStatus) {
              const release = view.watchUnlocatedPermission?.(permission, onStatus);
              if (!release) return;
              const retained = { ...source, invalidate: () => onStatus("invalid") };
              retainedWatch.current = retained;
              return () => {
                if (retainedWatch.current === retained) retainedWatch.current = null;
                release();
              };
            },
            watchLocatedPermission(permission, onStatus) {
              const release = view.watchLocatedPermission?.(permission, onStatus);
              if (!release) return;
              const retained = { ...source, invalidate: () => onStatus("invalid") };
              retainedWatch.current = retained;
              return () => {
                if (retainedWatch.current === retained) retainedWatch.current = null;
                release();
              };
            },
          },
        });
      },
    );
    observation.current = { source, refresh: watcher.refresh };
    return () => {
      activeEffect = false;
      observation.current = null;
      watcher.stop();
    };
  }, [source]);

  const refresh = useCallback(() => {
    if (observation.current?.source === source) observation.current?.refresh();
  }, [source]);
  return { view: snapshot && snapshot.source === source ? snapshot.view : null, refresh };
}

export function topicControlCanWrite(
  view: TopicControlObservation | null,
  control?: TopicControlView,
) {
  return Boolean(
    control &&
    view?.access === "write" &&
    !view.signal.aborted &&
    !view.pending.has(control.scope.topicKey) &&
    (view.isCurrentTopic?.(control.scope.topicKey) ?? true),
  );
}

export function topicWriteGuard(
  enabled: boolean,
  view: TopicControlObservation | null | undefined,
  control?: TopicControlView,
) {
  return () => !enabled || topicControlCanWrite(view ?? null, control);
}

export function matchTopicControl(
  topics: ReadonlyMap<string, TopicControlView> | null,
  topic: { topicKey: string; taskId?: string; rootMessageId?: string },
) {
  let control = topics?.get(topic.topicKey);
  if (
    !control &&
    topics &&
    topic.rootMessageId &&
    topic.topicKey === `msg:${topic.rootMessageId}`
  ) {
    const matchingRoot = [...topics.values()].filter(
      (entry) => entry.scope.rootMessageId === topic.rootMessageId,
    );
    if (matchingRoot.length === 1) control = matchingRoot[0];
  }
  if (
    control &&
    (!topic.taskId || control.scope.taskId === topic.taskId) &&
    (!topic.rootMessageId || control.scope.rootMessageId === topic.rootMessageId)
  )
    return control;
}

export function topicPermissions(control: TopicControlView) {
  return control.permissions.filter((permission) => {
    const delegation = control.delegations.find(
      (entry) => entry.delegationId === permission.delegationId,
    );
    if (
      !delegation ||
      delegation.recipient.targetAgentId !== permission.turn.targetAgentId ||
      delegation.recipient.targetServerId !== permission.turn.targetServerId
    )
      return false;
    return (
      permission.visibility !== "actionable" ||
      Boolean(delegation.turn && sameTopicTurn(delegation.turn, permission.turn))
    );
  });
}

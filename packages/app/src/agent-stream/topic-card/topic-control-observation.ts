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

export function observeTopicControl(
  client: Client,
  scope: Scope,
  publish: (observation: TopicControlObservation) => void,
) {
  let current: (Watermark & { subscriptionId: string }) | null = null;
  let access: Access = "none";
  let stopped = false;
  let paneObserving = true;
  let authority = new AbortController();
  let request: AbortController | undefined;
  let topics: Topics | null = null;
  let unlocatedPermissions = NO_UNLOCATED_PERMISSIONS;
  const pending = new Set<string>();
  const permissionWatchers = new Set<{
    key: string;
    onStatus: Parameters<WatchUnlocatedPermission>[1];
  }>();
  let permissionsPending = false;
  let listedRevision: number | undefined;
  let transportFailed = false;

  const hasUnlocatedPermission = (key: string) =>
    unlocatedPermissions.some((permission) => originalPermissionKey(permission) === key) &&
    ![...(topics?.values() ?? [])].some((topic) =>
      topic.permissions.some(
        ({ turn, sourceRequestId }) => originalPermissionKey({ ...turn, sourceRequestId }) === key,
      ),
    );

  const watchUnlocatedPermission: WatchUnlocatedPermission = (permission, onStatus) => {
    const key = originalPermissionKey(permission);
    if (
      !paneObserving ||
      stopped ||
      access !== "write" ||
      permissionsPending ||
      !hasUnlocatedPermission(key)
    )
      return;
    const watcher = { key, onStatus };
    permissionWatchers.add(watcher);
    // The destination can outlive the topic pane. Keep this exact source observed until it closes.
    return () => {
      permissionWatchers.delete(watcher);
      stopIfUnused();
    };
  };

  const emit = () => {
    const { signal } = authority;
    if (paneObserving)
      publish({
        topics,
        unlocatedPermissions,
        access,
        pending: new Set(pending),
        signal,
        ...(transportFailed ? { transportFailed: true } : {}),
        isCurrentTopic: (topicKey) =>
          !signal.aborted && Boolean(topics?.has(topicKey)) && !pending.has(topicKey),
        watchUnlocatedPermission,
      });
    for (const { key, onStatus } of permissionWatchers) {
      if (access !== "write" || !hasUnlocatedPermission(key)) onStatus("invalid");
      else onStatus(permissionsPending ? "checking" : "verified");
    }
  };
  const reset = (next: Access) => {
    request?.abort();
    authority.abort();
    authority = new AbortController();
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
  const subscription = client.subscribeWorkspaceTopicControl(scope, {
    onTransportFailure: transportFailure,
  });

  const refresh = (expected: Watermark) => {
    if (access === "none") return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const { signal } = controller;
    void (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (signal.aborted) return;
        let cursor: string | undefined;
        let revision: number | undefined;
        const visited = new Set<string>();
        const next = new Map<string, TopicControlView>();
        const nextUnlocated = new Map<string, UnlocatedPermission>();
        do {
          const { result } = await client.listWorkspaceTopicControl({ ...scope, cursor });
          if (signal.aborted) return;
          if (result.status === "stale_cursor") {
            permissionsPending = true;
            emit();
            break;
          }
          if (result.status !== "ok") {
            transportFailed = false;
            reset("none");
            return;
          }
          const snapshot = result.snapshot;
          if (!isCurrentSnapshot(snapshot, scope, expected, revision)) break;
          for (const permission of snapshot.unlocatedPermissions ?? []) {
            nextUnlocated.set(originalPermissionKey(permission), permission);
          }
          revision = snapshot.revision;
          for (const topic of snapshot.topics) {
            const address = topic.scope;
            if (
              address.workspaceId === scope.workspaceId &&
              address.mainAgentId === scope.mainAgentId &&
              address.topicKey !== "*"
            ) {
              next.set(
                address.topicKey,
                access === "read_only" ? readOnlyProjection(topic) : topic,
              );
            }
          }
          cursor = snapshot.nextCursor ?? undefined;
          if (!cursor) {
            if (current) current.revision = revision;
            listedRevision = revision;
            topics = next;
            unlocatedPermissions = [...nextUnlocated.values()];
            permissionsPending = false;
            pending.clear();
            transportFailed = false;
            emit();
            return;
          }
          if (visited.has(cursor)) break;
          visited.add(cursor);
        } while (cursor);
      }
      if (!signal.aborted) reset(access);
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      if (error instanceof DaemonConnectionError) {
        // The snapshot RPC can time out while the subscription is still valid.
        transportFailed = true;
        reset(access);
      } else {
        reset("none");
      }
    });
  };

  const updateAccess = (change: unknown, expected: Watermark) => {
    const next = readAccessChange(change);
    // Recovery from no read access needs a new SDK acknowledgement.
    if (next === "none") {
      transportFailed = false;
      reset("none");
    } else if (next && access !== "none" && next !== access) {
      reset(next);
      refresh(expected);
    }
  };

  const unsubscribe = subscription.subscribe({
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
      refresh(current);
    },
    update(message) {
      if (stopped || message.type !== "workspace.topic.control.updated" || !current) return;
      const update = message.payload;
      if (
        update.subscriptionId !== current.subscriptionId ||
        update.workspaceId !== scope.workspaceId ||
        update.mainAgentId !== scope.mainAgentId ||
        update.snapshotEpoch !== current.snapshotEpoch
      )
        return;
      if (update.topicKey === "*") {
        updateAccess(update.change, current);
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
      if (update.change.kind === "removed" && topics?.has(update.topicKey)) {
        const remaining = new Map(topics);
        remaining.delete(update.topicKey);
        topics = remaining;
      }
      emit();
      refresh(current);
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

  function stopIfUnused() {
    if (stopped || paneObserving || permissionWatchers.size) return;
    stopped = true;
    request?.abort();
    authority.abort();
    current = null;
    unsubscribe();
    void subscription.release().catch(() => {});
  }

  return {
    refresh() {
      if (!current || access === "none") return;
      for (const key of topics?.keys() ?? []) pending.add(key);
      emit();
      refresh(current);
    },
    stop() {
      paneObserving = false;
      authority.abort();
      stopIfUnused();
    },
  };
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
    const watcher = observeTopicControl(
      source.client,
      { workspaceId: source.workspaceId, mainAgentId: source.mainAgentId },
      (view) =>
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
          },
        }),
    );
    observation.current = { source, refresh: watcher.refresh };
    return () => {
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

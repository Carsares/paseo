import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  originalPermissionKey,
  topicPermissions,
  useTopicControlObservation,
  type TopicControlObservation,
  type UnlocatedPermission,
  type WatchUnlocatedPermission,
} from "@/agent-stream/topic-card/topic-control-observation";
import { TopicControlSurface } from "@/agent-stream/topic-card/topic-control-surface";
import { Button } from "@/components/ui/button";
import type { WorkspaceDurableItem } from "@getpaseo/protocol/messages";
import type { TFunction } from "i18next";
import { useFetchQuery } from "@/data/query";
import { DurableItemCard } from "@/durable-items/card";
import { isAuthorizationDurableItem, listDurableItems } from "@/durable-items/model";
import { useAppVisible } from "@/hooks/use-app-visible";
import { selectOriginalPermission } from "@/panels/agent-panel";
import {
  getHostRuntimeStore,
  useHostRuntimeSnapshot,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import {
  watchWorkspaceNavigation,
  type WorkspaceNavigationOwner,
} from "@/stores/navigation-active-workspace-store/navigation";
import { useSessionStore } from "@/stores/session-store";
import { watchWorkspaceTabOpen } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import {
  buildTopicAgentKey,
  useTopicStreamViewStore,
  type TopicAttentionTarget,
} from "@/stores/topic-stream-view-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

interface WorkspaceRequest {
  id: string;
  label: string;
  kind: "permission" | "authorization";
  open(): void;
}

interface TopicLocation {
  topicKey: string;
  taskId?: string;
  rootMessageId?: string;
}

interface AuthorizationProps {
  serverId: string;
  workspaceId: string;
  mainAgentId: string | null;
  topicKey?: string;
  navigationFocus: WorkspaceNavigationOwner;
  close(): void;
  revealMainAgent(agentId: string): boolean;
}

function useAuthorizationSource(serverId: string, host: HostRuntimeSnapshot | null) {
  const client = host?.connectionStatus === "online" ? host.client : null;
  const subscribe = useCallback(
    (notify: () => void) =>
      client?.on("status", (message) => {
        if (message.payload.status === "server_info") notify();
      }) ?? (() => {}),
    [client],
  );
  const getInfo = useCallback(() => client?.getLastServerInfoMessage() ?? null, [client]);
  const info = useSyncExternalStore(subscribe, getInfo, getInfo);
  const canRead = info?.permissions?.includes("workspace.read") === true;
  const isCurrentHost = useCallback(() => {
    const current = getHostRuntimeStore().getSnapshot(serverId);
    return Boolean(
      client &&
      canRead &&
      current?.connectionStatus === "online" &&
      current.client === client &&
      current.clientGeneration === host?.clientGeneration &&
      current.connectionEpoch === host?.connectionEpoch &&
      getInfo() === info,
    );
  }, [canRead, client, getInfo, host, info, serverId]);
  return { client, canRead, info, isCurrentHost };
}

export function WorkspaceAutopilotAuthorization(props: AuthorizationProps) {
  const host = useHostRuntimeSnapshot(props.serverId);
  const source = useAuthorizationSource(props.serverId, host);
  return (
    <WorkspaceAuthorizationList
      key={JSON.stringify([
        props.serverId,
        props.workspaceId,
        props.mainAgentId,
        props.topicKey,
        host?.clientGeneration,
        host?.connectionEpoch,
        source.info?.permissions,
        source.info?.features?.workspaceTopicControlV1,
        source.info?.features?.workspaceDurableItemsV1,
      ])}
      host={host}
      source={source}
      {...props}
    />
  );
}

type OpenTopic = (scope: TopicLocation, attention: TopicAttentionTarget) => void;
type OpenOriginalPermission = (
  permission: UnlocatedPermission,
  watch: WatchUnlocatedPermission,
) => void;

interface PermissionLookup {
  status: "pending" | "failed";
  id: string;
}

function isCurrentPermissionDestination(expected: HostRuntimeSnapshot) {
  const current = getHostRuntimeStore().getSnapshot(expected.serverId);
  return (
    current?.connectionStatus === "online" &&
    current.client === expected.client &&
    current.clientGeneration === expected.clientGeneration &&
    current.connectionEpoch === expected.connectionEpoch
  );
}

function useOriginalPermissionLookup(
  {
    serverId,
    workspaceId,
    navigationFocus,
    close,
  }: Pick<AuthorizationProps, "serverId" | "workspaceId" | "navigationFocus" | "close">,
  isCurrentHost: () => boolean,
) {
  const activeLookup = useRef<AbortController | null>(null);
  const [lookup, setLookup] = useState<PermissionLookup | null>(null);
  const cancel = useCallback(() => {
    activeLookup.current?.abort();
    activeLookup.current = null;
  }, []);
  useLayoutEffect(() => cancel, [cancel]);
  const closeList = useCallback(() => {
    cancel();
    close();
  }, [cancel, close]);
  const openOriginalPermission = useCallback<OpenOriginalPermission>(
    async (permission, watch) => {
      if (activeLookup.current || !isCurrentHost()) return;
      const id = originalPermissionKey(permission);
      const { targetServerId, targetAgentId } = permission;
      const destination = getHostRuntimeStore().getSnapshot(targetServerId);
      if (destination?.connectionStatus !== "online" || !destination.client) {
        setLookup({ status: "failed", id });
        return;
      }

      const lookupController = new AbortController();
      activeLookup.current = lookupController;
      setLookup({ status: "pending", id });
      try {
        const targetWorkspaceId = await findPermissionWorkspace({
          destination,
          permission,
          sourceWorkspaceId: targetServerId === serverId ? workspaceId : undefined,
        });
        if (lookupController.signal.aborted) return;
        if (!isCurrentHost() || !isCurrentPermissionDestination(destination)) {
          setLookup({ status: "failed", id });
          return;
        }
        if (!targetWorkspaceId) {
          setLookup({ status: "failed", id });
          return;
        }
        const targetSelection = { serverId: targetServerId, workspaceId: targetWorkspaceId };
        const workspaceKey = buildWorkspaceTabPersistenceKey(targetSelection);
        if (!workspaceKey) {
          setLookup({ status: "failed", id });
          return;
        }
        const openRequestId = Symbol();
        if (
          !selectOriginalPermission(serverId, permission, watch, {
            workspaceId: targetWorkspaceId,
            watchNavigation: (onOpen, onLeave) => {
              const stopRoute = watchWorkspaceNavigation(
                navigationFocus,
                { serverId, workspaceId },
                targetSelection,
                onLeave,
              );
              const stopTab = watchWorkspaceTabOpen(workspaceKey, openRequestId, onOpen, onLeave);
              const stopOwner = navigationFocus.onDispose(onLeave);
              return () => {
                stopRoute();
                stopTab();
                stopOwner();
              };
            },
          })
        ) {
          setLookup({ status: "failed", id });
          return;
        }
        navigateToWorkspace({
          ...targetSelection,
          target: { kind: "agent", agentId: targetAgentId },
          asTab: true,
          openRequestId,
        });
        closeList();
      } finally {
        if (activeLookup.current === lookupController) activeLookup.current = null;
      }
    },
    [closeList, isCurrentHost, navigationFocus, serverId, workspaceId],
  );
  return { closeList, lookup, openOriginalPermission };
}

async function findPermissionWorkspace({
  destination,
  permission,
  sourceWorkspaceId,
}: {
  destination: HostRuntimeSnapshot;
  permission: UnlocatedPermission;
  sourceWorkspaceId?: string;
}) {
  const { targetServerId, targetAgentId } = permission;
  const session = useSessionStore.getState().sessions[targetServerId];
  const agent = session?.agents.get(targetAgentId) ?? session?.agentDetails.get(targetAgentId);
  const knownWorkspaceId = normalizeWorkspaceOpaqueId(agent?.workspaceId ?? sourceWorkspaceId);
  if (knownWorkspaceId || !destination.client) return knownWorkspaceId;
  try {
    const result = await destination.client.fetchAgent({ agentId: targetAgentId });
    return result?.agent.id === targetAgentId
      ? normalizeWorkspaceOpaqueId(result.agent.workspaceId)
      : null;
  } catch {
    return null;
  }
}

// The daemon returns the newest 32 records per topic, with no total for that window.
const TOPIC_PERMISSION_WINDOW = 32;

function hasFullPermissionWindow(
  topics: TopicControlObservation["topics"] | undefined,
  topicKey: string | undefined,
) {
  if (!topics) return false;
  return [...topics].some(
    ([key, topic]) =>
      (!topicKey || key === topicKey) && topic.permissions.length >= TOPIC_PERMISSION_WINDOW,
  );
}

function locatedPermissions(
  view: TopicControlObservation | null,
  topicKey: string | undefined,
  openTopic: OpenTopic,
  openOriginalPermission: OpenOriginalPermission,
): WorkspaceRequest[] {
  if (!view?.isCurrentTopic) return [];
  const { isCurrentTopic, watchLocatedPermission } = view;
  return [...(view.topics ?? [])].flatMap(([key, topic]) => {
    if ((topicKey && key !== topicKey) || !isCurrentTopic(key)) return [];
    return topicPermissions(topic)
      .filter((permission) => permission.state === "pending")
      .map((permission) => {
        const address: UnlocatedPermission = {
          targetServerId: permission.turn.targetServerId,
          targetAgentId: permission.turn.targetAgentId,
          sourceRequestId: permission.sourceRequestId,
        };
        const requestKey = originalPermissionKey(address);
        return {
          id: JSON.stringify([key, requestKey]),
          label:
            permission.request?.title || permission.request?.name || permission.sourceRequestId,
          kind: "permission",
          open: () => {
            if (!isCurrentTopic(key)) return;
            if (view.access === "write" && watchLocatedPermission) {
              void openOriginalPermission(address, watchLocatedPermission);
              return;
            }
            openTopic(topic.scope, { kind: "permission", requestKey });
          },
        };
      });
  });
}

function unlocatedPermissions(
  view: TopicControlObservation | null,
  t: TFunction,
  openOriginalPermission: OpenOriginalPermission,
): WorkspaceRequest[] {
  if (view?.access !== "write" || view.signal.aborted) return [];
  const watch = view.watchUnlocatedPermission;
  if (!watch) return [];
  return (view.unlocatedPermissions ?? []).map((permission) => ({
    id: originalPermissionKey(permission),
    label: t("topicWorkbench.control.openUnlocatedPermission", {
      request: permission.sourceRequestId,
      agent: permission.targetAgentId,
      host: permission.targetServerId,
    }),
    kind: "permission",
    open: () => openOriginalPermission(permission, watch),
  }));
}

function pendingAuthorizations(
  items: readonly WorkspaceDurableItem[],
  topicKey: string | undefined,
  openAuthorization: (item: WorkspaceDurableItem) => void,
): WorkspaceRequest[] {
  return items.flatMap((item) => {
    if (item.status !== "pending" || !isAuthorizationDurableItem(item)) return [];
    const taskKey = item.taskId ? `task:${item.taskId}` : undefined;
    const rootKey = item.rootMessageId ? `msg:${item.rootMessageId}` : undefined;
    const key = item.topicKey ?? taskKey ?? rootKey;
    if (topicKey && key !== topicKey) return [];
    return [
      {
        id: item.requestId,
        label: item.title,
        kind: "authorization",
        open: () => openAuthorization(item),
      },
    ];
  });
}

function hasTopicControlFailure(
  expectsTopicControl: boolean,
  view: TopicControlObservation | null,
): boolean {
  return expectsTopicControl && Boolean(view?.transportFailed || view?.access === "none");
}

function isTopicControlLoading(
  expectsTopicControl: boolean,
  view: TopicControlObservation | null,
  topicKey: string | undefined,
): boolean {
  if (!expectsTopicControl) return false;
  if (!view?.topics) return true;
  return topicKey ? view.pending.has(topicKey) : view.pending.size > 0;
}

function authorizationListStatus(
  t: TFunction,
  {
    online,
    canRead,
    expectsTopicControl,
    decisionsUnavailable,
    decisionsKnown,
    view,
    topicKey,
    count,
  }: {
    online: boolean;
    canRead: boolean;
    expectsTopicControl: boolean;
    decisionsUnavailable: boolean;
    decisionsKnown: boolean;
    view: TopicControlObservation | null;
    topicKey: string | undefined;
    count: number;
  },
) {
  if (canRead && hasFullPermissionWindow(view?.topics, topicKey)) {
    return t("topicWorkbench.header.actionPendingTruncated");
  }
  if (!online) return t("mainControlAutopilot.offline");
  if (!canRead) return t("mainControlAutopilot.accessDenied");
  if (decisionsUnavailable || hasTopicControlFailure(expectsTopicControl, view)) {
    return count > 0
      ? t("topicWorkbench.header.actionPendingPartial", { count })
      : t("topicWorkbench.header.actionLoadFailed");
  }
  if (!decisionsKnown || isTopicControlLoading(expectsTopicControl, view, topicKey)) {
    return t("common.loading");
  }
  return count === 0 ? t("topicWorkbench.header.actionPending", { count: 0 }) : null;
}

function useAuthorizationDecisions(
  serverId: string,
  workspaceId: string,
  host: HostRuntimeSnapshot | null,
  { client, canRead, info, isCurrentHost }: ReturnType<typeof useAuthorizationSource>,
) {
  const appVisible = useAppVisible();
  const canListDecisions = Boolean(canRead && info?.features?.workspaceDurableItemsV1);
  const durable = useFetchQuery({
    // Durable item updates and decisions invalidate this workspace prefix.
    queryKey: [
      "topic-header-durable-items",
      serverId,
      workspaceId,
      host?.clientGeneration,
      host?.connectionEpoch,
    ],
    dataShape: "value",
    staleTimeMs: 0,
    enabled: canListDecisions && appVisible,
    refetchInterval: info?.features?.workspaceButlerV1 ? false : 15_000,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!client || !isCurrentHost()) throw new Error("Workspace connection changed");
      const items = await listDurableItems(client, { workspaceId }, signal);
      if (!isCurrentHost()) throw new Error("Workspace connection changed");
      return items;
    },
  });
  return {
    decisions:
      canListDecisions && durable.isSuccess && durable.isFetchedAfterMount
        ? durable.data
        : undefined,
    decisionsUnavailable: !canListDecisions || durable.isError,
  };
}

function WorkspaceAuthorizationList({
  serverId,
  workspaceId,
  mainAgentId,
  topicKey,
  navigationFocus,
  close,
  revealMainAgent,
  host,
  source,
}: AuthorizationProps & {
  host: HostRuntimeSnapshot | null;
  source: ReturnType<typeof useAuthorizationSource>;
}) {
  const { t } = useTranslation();
  const { client, canRead, info, isCurrentHost } = source;
  const expectsTopicControl = Boolean(mainAgentId && info?.features?.workspaceTopicControlV1);
  const observeTopic = Boolean(canRead && expectsTopicControl);
  const { view } = useTopicControlObservation(client, workspaceId, mainAgentId ?? "", observeTopic);
  const { closeList, lookup, openOriginalPermission } = useOriginalPermissionLookup(
    { serverId, workspaceId, navigationFocus, close },
    isCurrentHost,
  );
  const { decisions, decisionsUnavailable } = useAuthorizationDecisions(
    serverId,
    workspaceId,
    host,
    source,
  );
  const openTopic = useCallback(
    (scope: TopicLocation, attention: TopicAttentionTarget) => {
      if (!isCurrentHost() || !mainAgentId || !revealMainAgent(mainAgentId)) return;
      const store = useTopicStreamViewStore.getState();
      const key = buildTopicAgentKey(serverId, mainAgentId);
      store.requestScrollToTopic(key, scope.topicKey, true, { ...scope, workspaceId, attention });
      closeList();
    },
    [closeList, isCurrentHost, mainAgentId, revealMainAgent, serverId, workspaceId],
  );

  const [selectedAuthorization, setSelectedAuthorization] = useState<WorkspaceDurableItem | null>(
    null,
  );
  const openAuthorization = useCallback(
    (item: WorkspaceDurableItem) => {
      if (!isCurrentHost()) return;
      setSelectedAuthorization(item);
    },
    [isCurrentHost],
  );
  const backToList = useCallback(() => setSelectedAuthorization(null), []);
  const activeAuthorization = canRead ? selectedAuthorization : null;

  const requests = useMemo(() => {
    if (!canRead) return [];
    return [
      ...locatedPermissions(view, topicKey, openTopic, openOriginalPermission),
      ...(topicKey ? [] : unlocatedPermissions(view, t, openOriginalPermission)),
      ...pendingAuthorizations(decisions ?? [], topicKey, openAuthorization),
    ];
  }, [canRead, decisions, openAuthorization, openOriginalPermission, openTopic, t, topicKey, view]);

  const status = authorizationListStatus(t, {
    online: Boolean(client),
    canRead,
    expectsTopicControl,
    decisionsUnavailable,
    decisionsKnown: Boolean(decisions),
    view,
    topicKey,
    count: requests.length,
  });
  return (
    <TopicControlSurface
      title={t("shell.commandCenter.pending")}
      close={closeList}
      drawer
      testID="workspace-autopilot-authorization"
    >
      {activeAuthorization ? (
        <View style={styles.row}>
          <Button variant="ghost" onPress={backToList}>
            {t("common.back")}
          </Button>
          <DurableItemCard serverId={serverId} item={activeAuthorization} />
        </View>
      ) : (
        <>
          {status ? <Text style={styles.status}>{status}</Text> : null}
          {requests.map(({ id, label, kind, open }) => (
            <View key={id} style={styles.row}>
              <Text style={styles.status}>
                {t(
                  kind === "permission"
                    ? "topicWorkbench.directory.permissionTag"
                    : "topicWorkbench.durableItems.kind.authorization",
                )}
              </Text>
              <Button
                variant="ghost"
                onPress={open}
                disabled={lookup?.status === "pending"}
                loading={lookup?.status === "pending" && lookup.id === id}
              >
                {label}
              </Button>
              {lookup?.status === "failed" && lookup.id === id ? (
                <Text role="alert" style={styles.status}>
                  {t("topicWorkbench.control.originalPermissionUnavailable")}
                </Text>
              ) : null}
            </View>
          ))}
        </>
      )}
    </TopicControlSurface>
  );
}

const styles = StyleSheet.create((theme) => ({
  status: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  row: { alignItems: "flex-start", marginVertical: theme.spacing[2] },
}));

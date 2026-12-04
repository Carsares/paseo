import { useEffect } from "react";
import { router, usePathname, useRootNavigationState, type Href } from "expo-router";
import { useHostRegistryStatus } from "@/runtime/host-runtime";
import {
  navigateToWorkspace,
  useIsLastWorkspaceSelectionHydrated,
} from "@/stores/navigation-active-workspace-store";
import {
  buildTopicAgentKey,
  useTopicStreamViewStore,
  type TopicAttentionTarget,
} from "@/stores/topic-stream-view-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import {
  createNotificationOpenRouter,
  parseNotificationTopicCoordinates,
  resolveNotificationOpenAgentTarget,
} from "../model";
import { createNotificationOpenSource } from "../source";

let ready = false;
const waiters = new Set<() => void>();
function focusNotificationTopic(
  serverId: string,
  agentId: string,
  topicKey: string,
  workspaceId?: string,
  attention?: TopicAttentionTarget,
) {
  const store = useTopicStreamViewStore.getState();
  const agentKey = buildTopicAgentKey(serverId, agentId);
  const coordinates = parseNotificationTopicCoordinates(topicKey);
  store.requestScrollToTopic(agentKey, topicKey, true, {
    workspaceId,
    ...coordinates,
    attention,
  });
}

const notificationRouter = createNotificationOpenRouter({
  source: createNotificationOpenSource(),
  openAgent: (target) => {
    const resolved = resolveNotificationOpenAgentTarget(target);
    if (resolved.topicKey || resolved.attention) {
      focusNotificationTopic(
        resolved.serverId,
        resolved.agentId,
        resolved.topicKey ?? "",
        resolved.workspaceId,
        resolved.attention,
      );
    }
    navigateToAgent({
      serverId: resolved.serverId,
      agentId: resolved.agentId,
      workspaceId: resolved.workspaceId,
      pin: true,
    });
  },
  openTerminal: ({ serverId, workspaceId, terminalId }) =>
    navigateToWorkspace({
      serverId,
      workspaceId,
      target: { kind: "terminal", terminalId },
    }),
  openTodoDue: ({ serverId, workspaceId, agentId, topicKey }) => {
    if (agentId && topicKey) focusNotificationTopic(serverId, agentId, topicKey, workspaceId);
    if (agentId) {
      navigateToAgent({ serverId, agentId, workspaceId, pin: true });
    } else {
      navigateToWorkspace({ serverId, workspaceId });
    }
  },
  openRoute: (route) => router.navigate(route as Href),
  whenReadyToNavigate: () =>
    ready
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          waiters.add(resolve);
        }),
});

export function NotificationOpenRouter({ startupBlocked }: { startupBlocked: boolean }) {
  const root = useRootNavigationState();
  const pathname = usePathname();
  const registryStatus = useHostRegistryStatus();
  const selectionHydrated = useIsLastWorkspaceSelectionHydrated();
  // Index routes redirect during startup. Let their final leaf commit before dispatching a tap.
  const atStartupIndex = pathname === "/" || /^\/h\/[^/]+\/?$/.test(pathname);
  const canNavigate = Boolean(
    root?.key &&
    registryStatus === "ready" &&
    selectionHydrated &&
    !startupBlocked &&
    !atStartupIndex,
  );
  useEffect(() => {
    ready = canNavigate;
    if (ready) {
      for (const resolve of waiters) resolve();
      waiters.clear();
    }
    return () => {
      ready = false;
    };
  }, [canNavigate]);
  useEffect(() => notificationRouter.start(), []);
  return null;
}

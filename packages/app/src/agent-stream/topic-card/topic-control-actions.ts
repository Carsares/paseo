import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { TopicControlScope, TopicControlTurn } from "@getpaseo/protocol/topic-control";
import { useEffect, useMemo, useState } from "react";
import { i18n } from "@/i18n/i18next";

export type TopicControlIntent = "queue" | "steer" | "interrupt_confirmed";
export type ResolvedTopicRoute = Extract<
  Awaited<ReturnType<DaemonClient["resolveWorkspaceTopicControlTarget"]>>["result"],
  { status: "resolved" }
>;

export function sameTopicScope(left: TopicControlScope, right: TopicControlScope) {
  return (
    left.workspaceId === right.workspaceId &&
    left.mainAgentId === right.mainAgentId &&
    (left.topicKey === right.topicKey ||
      (left.rootMessageId !== undefined &&
        left.topicKey === `msg:${right.rootMessageId}` &&
        left.rootMessageId === right.rootMessageId)) &&
    (!left.taskId || left.taskId === right.taskId) &&
    (!left.rootMessageId || left.rootMessageId === right.rootMessageId)
  );
}

export function sameTopicTurn(left: TopicControlTurn, right: TopicControlTurn) {
  return (
    left.targetServerId === right.targetServerId &&
    left.targetAgentId === right.targetAgentId &&
    left.turnId === right.turnId &&
    left.sessionGeneration === right.sessionGeneration
  );
}

export async function resolveTopicRoute(
  client: Pick<DaemonClient, "resolveWorkspaceTopicControlTarget">,
  scope: TopicControlScope,
  intent: TopicControlIntent,
  explicitDelegationId?: string,
) {
  const { result } = await client.resolveWorkspaceTopicControlTarget({
    ...scope,
    intent,
    explicitDelegationId,
  });
  if (
    result.status !== "resolved" ||
    !sameTopicScope(scope, result.scope) ||
    !result.allowedIntents.includes(intent) ||
    (explicitDelegationId && result.delegationId !== explicitDelegationId)
  )
    return null;
  return result;
}

export async function queueVerifiedTopicInput(
  client: Pick<
    DaemonClient,
    "resolveWorkspaceTopicControlTarget" | "sendWorkspaceTopicControlInput"
  >,
  shownRoute: ResolvedTopicRoute,
  input: { clientMessageId: string; text: string; images?: { data: string; mimeType: string }[] },
  explicitDelegationId?: string,
  authority?: AbortSignal,
  expectedTurn?: TopicControlTurn,
) {
  const route = await resolveTopicRoute(client, shownRoute.scope, "queue", explicitDelegationId);
  if (
    authority?.aborted ||
    !route ||
    (expectedTurn && (!route.turn || !sameTopicTurn(expectedTurn, route.turn))) ||
    route.delegationId !== shownRoute.delegationId ||
    route.recipient.targetAgentId !== shownRoute.recipient.targetAgentId ||
    route.recipient.targetServerId !== shownRoute.recipient.targetServerId
  )
    throw new Error(i18n.t("topicWorkbench.control.targetChanged"));
  const { result } = await client
    .sendWorkspaceTopicControlInput({
      ...route.scope,
      delegationId: route.delegationId,
      routeRevision: route.routeRevision,
      intent: "queue",
      ...input,
    })
    .catch(() => {
      throw new Error(i18n.t("topicWorkbench.control.deliveryState.unknown"));
    });
  if (authority?.aborted) {
    throw new Error(i18n.t("topicWorkbench.control.deliveryState.unknown"));
  }
  if (result.status !== "accepted") {
    if (result.status === "unknown")
      throw new Error(i18n.t("topicWorkbench.control.deliveryState.unknown"));
    if (result.status === "target_changed")
      throw new Error(i18n.t("topicWorkbench.control.targetChanged"));
    throw new Error(i18n.t("topicWorkbench.control.sendFailed"));
  }
  if (
    result.receipt.clientMessageId !== input.clientMessageId ||
    result.receipt.delegationId !== route.delegationId ||
    result.receipt.recipient.targetAgentId !== route.recipient.targetAgentId ||
    result.receipt.recipient.targetServerId !== route.recipient.targetServerId
  ) {
    throw new Error(i18n.t("topicWorkbench.control.deliveryState.unknown"));
  }
  return result.receipt;
}

export function useVerifiedTopicRoute(
  client: DaemonClient | null,
  scope: TopicControlScope | null,
  enabled: boolean,
  explicitDelegationId?: string,
  revision?: number,
  routeRefresh?: object,
) {
  const { mainAgentId, rootMessageId, taskId, topicKey, workspaceId } = scope ?? {};
  const key = useMemo(
    () =>
      enabled && client && mainAgentId && topicKey && workspaceId
        ? {
            client,
            scope: { mainAgentId, rootMessageId, taskId, topicKey, workspaceId },
            explicitDelegationId,
            revision,
            routeRefresh,
          }
        : null,
    [
      client,
      enabled,
      explicitDelegationId,
      revision,
      routeRefresh,
      mainAgentId,
      rootMessageId,
      taskId,
      topicKey,
      workspaceId,
    ],
  );
  const [value, setValue] = useState<{
    key: NonNullable<typeof key>;
    route: ResolvedTopicRoute | null;
  }>();
  useEffect(() => {
    if (!key) return;
    let active = true;
    void resolveTopicRoute(key.client, key.scope, "queue", key.explicitDelegationId)
      .catch(() => null)
      .then((route) => {
        if (active) setValue({ key, route });
        return route;
      });
    return () => {
      active = false;
    };
  }, [key]);
  return value?.key === key ? (value?.route ?? null) : null;
}

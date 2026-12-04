import { buildHostRootRoute } from "@/utils/host-routes";
import type { NotificationOpenSource, NotificationTap } from "./source";
import type { TopicAttentionTarget } from "@/stores/topic-stream-view-store";

export const WEB_NOTIFICATION_CLICK_EVENT = "paseo:web-notification-click";

export type NotificationOpenTarget =
  | {
      kind: "todo_due";
      serverId: string;
      workspaceId: string;
      agentId?: string;
      topicKey?: string;
      todoId?: string;
    }
  | {
      kind: "agent";
      serverId: string;
      agentId: string;
      workspaceId?: string;
      topicKey?: string;
      attention?: TopicAttentionTarget;
    }
  | { kind: "terminal"; serverId: string; workspaceId: string; terminalId: string }
  | { kind: "host"; serverId: string };

export interface NotificationTopicCoordinates {
  taskId?: string;
  rootMessageId?: string;
}

export interface ParsedPermissionAttentionKey {
  serverId: string;
  targetAgentId: string;
  sourceRequestId: string;
}

export function parseNotificationTopicCoordinates(
  topicKey: string | undefined,
): NotificationTopicCoordinates {
  const trimmed = topicKey?.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("task:")) {
    const taskId = trimmed.slice(5).trim();
    return taskId ? { taskId } : {};
  }
  if (trimmed.startsWith("msg:")) {
    const rootMessageId = trimmed.slice(4).trim();
    return rootMessageId ? { rootMessageId } : {};
  }
  return {};
}

export function parsePermissionAttentionKey(
  requestKey: string,
): ParsedPermissionAttentionKey | null {
  try {
    const parsed: unknown = JSON.parse(requestKey);
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string"
    ) {
      const serverId = parsed[0].trim();
      const targetAgentId = parsed[1].trim();
      const sourceRequestId = parsed[2].trim();
      if (serverId && targetAgentId && sourceRequestId) {
        return { serverId, targetAgentId, sourceRequestId };
      }
    }
  } catch {
    // Ignore malformed permission keys.
  }
  return null;
}

export function resolveNotificationOpenAgentTarget(
  target: Omit<Extract<NotificationOpenTarget, { kind: "agent" }>, "kind">,
): Omit<Extract<NotificationOpenTarget, { kind: "agent" }>, "kind"> {
  if (target.attention?.kind !== "permission") {
    return target;
  }
  const parsed = parsePermissionAttentionKey(target.attention.requestKey);
  if (parsed && parsed.serverId === target.serverId) {
    return {
      serverId: target.serverId,
      agentId: parsed.targetAgentId,
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      ...(target.topicKey ? { topicKey: target.topicKey } : {}),
      attention: target.attention,
    };
  }
  return {
    serverId: target.serverId,
    agentId: target.agentId,
    ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    ...(target.topicKey ? { topicKey: target.topicKey } : {}),
  };
}

function readId(data: object, key: string): string {
  const value: unknown = Reflect.get(data, key);
  return typeof value === "string" ? value.trim() : "";
}

function normalizeReportAttentionItemId(entryId: string): string {
  if (
    entryId.startsWith("report:") ||
    entryId.startsWith("thread:") ||
    entryId.startsWith("stream:")
  ) {
    return entryId;
  }
  return `thread:${entryId}`;
}

function readTopicAttention(
  data: object,
  serverId: string,
  reason: string,
): TopicAttentionTarget | undefined {
  const target: unknown = Reflect.get(data, "topicAttention");
  if (!target || typeof target !== "object" || Array.isArray(target)) return;
  const kind = readId(target, "kind");
  if (reason === "finished" && kind === "report") {
    const entryId = readId(target, "entryId");
    if (entryId) return { kind: "reply", itemId: normalizeReportAttentionItemId(entryId) };
  }
  if (reason === "permission" && kind === "permission") {
    const targetAgentId = readId(target, "targetAgentId");
    const sourceRequestId = readId(target, "sourceRequestId");
    if (targetAgentId && sourceRequestId) {
      return {
        kind: "permission",
        requestKey: JSON.stringify([serverId, targetAgentId, sourceRequestId]),
      };
    }
  }
}

function parseAgentNotificationTarget(input: {
  data: object;
  serverId: string;
  agentId: string;
  workspaceId: string | undefined;
  reason: string | undefined;
}): Extract<NotificationOpenTarget, { kind: "agent" }> {
  const { data, serverId, agentId, workspaceId, reason } = input;
  const topicKey = readId(data, "topicKey");
  const hasTopic = Boolean(
    workspaceId && topicKey && (reason === "finished" || reason === "permission"),
  );
  const attention =
    hasTopic || reason === "permission"
      ? readTopicAttention(data, serverId, reason ?? "")
      : undefined;
  const target: Extract<NotificationOpenTarget, { kind: "agent" }> = {
    kind: "agent",
    serverId,
    agentId,
  };
  if (hasTopic && workspaceId && topicKey) {
    target.workspaceId = workspaceId;
    target.topicKey = topicKey;
  } else if (workspaceId && attention) {
    target.workspaceId = workspaceId;
  }
  if (attention) {
    target.attention = attention;
  }
  return target;
}

export function parseNotificationOpenTarget(data: unknown): NotificationOpenTarget | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const serverId = readId(data, "serverId");
  if (!serverId) return null;
  const workspaceId = readId(data, "workspaceId");
  const reason = readId(data, "reason");
  if (reason === "todo_due" && workspaceId) {
    const agentId = readId(data, "agentId");
    const topicKey = readId(data, "topicKey");
    const todoId = readId(data, "todoId");
    return {
      kind: "todo_due",
      serverId,
      workspaceId,
      ...(agentId ? { agentId } : {}),
      ...(topicKey ? { topicKey } : {}),
      ...(todoId ? { todoId } : {}),
    };
  }
  const terminalId = readId(data, "terminalId");
  if (workspaceId && terminalId) return { kind: "terminal", serverId, workspaceId, terminalId };
  const agentId = readId(data, "agentId");
  if (agentId) {
    return parseAgentNotificationTarget({ data, serverId, agentId, workspaceId, reason });
  }
  return { kind: "host", serverId };
}

interface NotificationOpenRouterDeps {
  source: NotificationOpenSource;
  openAgent: (target: Omit<Extract<NotificationOpenTarget, { kind: "agent" }>, "kind">) => void;
  openRoute: (route: string) => void;
  openTerminal: (target: Extract<NotificationOpenTarget, { kind: "terminal" }>) => void;
  openTodoDue?: (target: Extract<NotificationOpenTarget, { kind: "todo_due" }>) => void;
  whenReadyToNavigate: () => Promise<void>;
}

export function createNotificationOpenRouter(deps: NotificationOpenRouterDeps) {
  const handledIds = new Set<string>();
  let launchTaken = false;
  async function receive(tap: NotificationTap) {
    if (handledIds.has(tap.id)) return;
    handledIds.add(tap.id);
    await deps.whenReadyToNavigate();
    const target = parseNotificationOpenTarget(tap.data);
    if (target?.kind === "todo_due") {
      if (deps.openTodoDue) {
        deps.openTodoDue(target);
      } else if (target.agentId) {
        deps.openAgent({ serverId: target.serverId, agentId: target.agentId });
      }
    } else if (target?.kind === "agent") {
      const { kind: _, ...agent } = target;
      deps.openAgent(agent);
    } else if (target?.kind === "terminal") {
      deps.openTerminal(target);
    } else if (target?.kind === "host") {
      deps.openRoute(buildHostRootRoute(target.serverId));
    }
    deps.source.acknowledge(tap);
  }
  return {
    start() {
      const unsubscribe = deps.source.subscribe((tap) => {
        void receive(tap);
      });
      if (!launchTaken) {
        launchTaken = true;
        void deps.source.takeLaunchTap().then((tap) => {
          return tap ? receive(tap) : undefined;
        });
      }
      return unsubscribe;
    },
  };
}

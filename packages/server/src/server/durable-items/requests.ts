import { join } from "node:path";
import type { Logger } from "pino";
import type { AgentStorage } from "../agent/agent-storage.js";
import { WorkspaceTaskLedgerStore } from "../agent/task-ledger/index.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import { DurableItemEvidenceError } from "./evidence.js";
import { TopicDecisionError } from "../topic-threads/reply-router.js";
import {
  DurableItemConflictError,
  DurableItemDismissError,
  DurableItemStore,
  RetiredDurableItemError,
} from "./store.js";

type DurableItemRequest = Extract<
  SessionInboundMessage,
  {
    type:
      | "workspace.durable_item.list.request"
      | "workspace.durable_item.decide.request"
      | "workspace.durable_item.dismiss.request";
  }
>;
type DurableItemResponse = Extract<
  SessionOutboundMessage,
  {
    type:
      | "workspace.durable_item.list.response"
      | "workspace.durable_item.decide.response"
      | "workspace.durable_item.dismiss.response";
  }
>;

export function openDurableItemStore(input: {
  paseoHome: string;
  serverId: string;
  workspaceRegistry: Pick<WorkspaceRegistry, "get">;
  agentStorage: Pick<AgentStorage, "get">;
  logger?: Pick<Logger, "warn">;
  proveHistoricalBlocker?: ConstructorParameters<
    typeof DurableItemStore
  >[0]["proveHistoricalBlocker"];
}): DurableItemStore {
  return new DurableItemStore({
    filePath: join(input.paseoHome, "durable-items", "items.json"),
    serverId: input.serverId,
    getWorkspace: (id) => input.workspaceRegistry.get(id),
    getSourceAgent: (id) => input.agentStorage.get(id),
    proveHistoricalBlocker: input.proveHistoricalBlocker,
    logger: input.logger,
    taskLedger: new WorkspaceTaskLedgerStore(input.paseoHome),
  });
}

export async function handleDurableItemRequest(
  request: DurableItemRequest,
  context: {
    store: DurableItemStore;
    serverId: string;
    principalId: string;
    logger: Logger;
    assertCurrent?: () => void;
  },
): Promise<DurableItemResponse> {
  const { type, requestId, ...input } = request;
  if (type === "workspace.durable_item.list.request") {
    try {
      const page = await context.store.list({ ...input, serverId: context.serverId });
      return {
        type: "workspace.durable_item.list.response",
        payload: { requestId, ...page, error: null },
      };
    } catch (error) {
      context.logger.warn({ err: error }, "Failed to list durable items");
      return {
        type: "workspace.durable_item.list.response",
        payload: { requestId, items: [], nextCursor: null, error: "Unable to list durable items." },
      };
    }
  }

  const { workspaceId, durableItemRequestId } = request;
  const reply = { requestId, workspaceId, durableItemRequestId };
  if (type === "workspace.durable_item.dismiss.request") {
    type Payload = Extract<
      DurableItemResponse,
      {
        type: "workspace.durable_item.dismiss.response";
      }
    >["payload"];
    const respond = (
      item: Payload["item"],
      error: string | null,
      errorCode?: Payload["errorCode"],
    ): DurableItemResponse => ({
      type: "workspace.durable_item.dismiss.response",
      payload: { ...reply, item, error, ...(errorCode ? { errorCode } : {}) },
    });
    try {
      const item = await context.store.dismiss(
        {
          workspaceId,
          requestId: durableItemRequestId,
          expectedRevision: request.expectedRevision,
          bulk: request.bulk,
          retireBusinessItems: true,
          serverId: context.serverId,
        },
        context.assertCurrent,
      );
      return respond(item, null);
    } catch (error) {
      if (error instanceof DurableItemConflictError)
        return respond(error.item, error.message, "stale_item");
      if (error instanceof RetiredDurableItemError)
        return respond(null, error.message, "ineligible");
      if (error instanceof DurableItemDismissError) return respond(null, error.message, error.code);
      if (error instanceof TopicDecisionError) return respond(null, error.message, "access_denied");
      context.logger.warn({ err: error, workspaceId }, "Failed to dismiss durable item");
      return respond(null, "Unable to dismiss this durable item.", "write_failed");
    }
  }
  try {
    const item = await context.store.decide(
      {
        workspaceId,
        durableItemRequestId,
        expectedRevision: request.expectedRevision,
        decision: request.decision,
        note: request.note,
        serverId: context.serverId,
        principalId: context.principalId,
      },
      context.assertCurrent,
      { authorizationOnly: true },
    );
    return {
      type: "workspace.durable_item.decide.response",
      payload: { ...reply, item, error: null },
    };
  } catch (error) {
    if (error instanceof DurableItemEvidenceError) {
      return {
        type: "workspace.durable_item.decide.response",
        payload: { ...reply, item: null, error: error.message, errorCode: error.errorCode },
      };
    }
    if (error instanceof TopicDecisionError || error instanceof RetiredDurableItemError) {
      return {
        type: "workspace.durable_item.decide.response",
        payload: { ...reply, item: null, error: error.message },
      };
    }
    if (error instanceof DurableItemConflictError) {
      return {
        type: "workspace.durable_item.decide.response",
        payload: { ...reply, item: error.item, error: error.message },
      };
    }
    context.logger.warn({ err: error, workspaceId }, "Failed to decide durable item");
    return {
      type: "workspace.durable_item.decide.response",
      payload: { ...reply, item: null, error: "Unable to decide this durable item." },
    };
  }
}

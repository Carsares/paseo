import type {
  WorkspaceTopicDecideRequest,
  WorkspaceTopicDecideResponse,
} from "@getpaseo/protocol/messages";

const retiredMessage = "Workspace topic decisions have been retired.";

export class RetiredTopicDecisionError extends Error {
  constructor() {
    super(retiredMessage);
  }
}

// COMPAT(retiredTopicDecision): keep the request and reply shapes for older clients.
export function retiredTopicDecision(
  request: WorkspaceTopicDecideRequest,
): WorkspaceTopicDecideResponse["payload"] {
  const { requestId, workspaceId, topicKey } = request;
  return {
    requestId,
    workspaceId,
    topicKey,
    accepted: false,
    durableItem: null,
    task: null,
    routedTo: "none",
    targetAgentId: null,
    entry: null,
    error: retiredMessage,
  };
}

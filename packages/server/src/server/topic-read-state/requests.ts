import type {
  WorkspaceTopicReadGetStateRequest,
  WorkspaceTopicReadGetStateResponse,
  WorkspaceTopicReadMarkAllRequest,
  WorkspaceTopicReadMarkAllResponse,
  WorkspaceTopicReadMarkRequest,
  WorkspaceTopicReadMarkResponse,
  WorkspaceTopicReadResolveConfirmationRequest,
  WorkspaceTopicReadResolveConfirmationResponse,
  WorkspaceTopicReadUpdatedMessage,
} from "@getpaseo/protocol/messages";
import type { TopicReadKey, TopicReadScope, TopicReadStateStore } from "./store.js";

export type TopicReadRequest =
  | WorkspaceTopicReadGetStateRequest
  | WorkspaceTopicReadMarkRequest
  | WorkspaceTopicReadResolveConfirmationRequest
  | WorkspaceTopicReadMarkAllRequest;

type TopicReadResponse =
  | WorkspaceTopicReadGetStateResponse
  | WorkspaceTopicReadMarkResponse
  | WorkspaceTopicReadResolveConfirmationResponse
  | WorkspaceTopicReadMarkAllResponse;

export interface TopicReadRequestOptions {
  store: TopicReadStateStore;
  /** Resolve only visible, active workspace/main-agent pairs for this caller. */
  resolveScopes(selector: Partial<TopicReadKey>): Promise<readonly TopicReadScope[]>;
  emitUpdated?: (message: WorkspaceTopicReadUpdatedMessage) => void;
  /** Clear only a still-current finished attention after checking the latest topics against the snapshot. */
  reconcileFinishedAttention?: (
    snapshot: WorkspaceTopicReadUpdatedMessage["payload"]["snapshot"],
  ) => Promise<void>;
  includeSummary?: boolean;
  canContinue?: () => boolean;
  onError?: (error: unknown) => void;
}

export async function handleTopicReadRequest(
  request: TopicReadRequest,
  options: TopicReadRequestOptions,
): Promise<TopicReadResponse> {
  const { requestId, workspaceId, mainAgentId } = request;
  const forClient = (snapshot: WorkspaceTopicReadUpdatedMessage["payload"]["snapshot"]) => {
    if (options.includeSummary !== false) return snapshot;
    const { summary: _summary, ...legacy } = snapshot;
    return legacy;
  };
  try {
    const resolved = await options.resolveScopes({ workspaceId, mainAgentId });
    const scopes = resolved.filter(
      (scope) =>
        (workspaceId === undefined || scope.workspaceId === workspaceId) &&
        (mainAgentId === undefined || scope.mainAgentId === mainAgentId),
    );
    if (options.canContinue?.() === false)
      return errorResponse(request, "Workspace topic access changed.");
    const [selectedScope] = scopes;
    if (!selectedScope && request.type !== "workspace.topic_read.mark_all.request")
      return errorResponse(request, "Workspace topic scope is unavailable.");
    const guarded = (scope: TopicReadScope) => ({ ...scope, canContinue: options.canContinue });
    switch (request.type) {
      case "workspace.topic_read.get_state.request": {
        const mutation = await options.store.refresh(guarded(selectedScope));
        await publishMutation(options, mutation, false);
        const { snapshot } = mutation;
        return {
          type: "workspace.topic_read.get_state.response",
          payload: { requestId, snapshot: forClient(snapshot), error: null },
        };
      }
      case "workspace.topic_read.mark.request": {
        const mutation = await options.store.mark(guarded(selectedScope), request);
        await publishMutation(
          options,
          mutation,
          request.mode === "read" && request.entryId === undefined,
        );
        return {
          type: "workspace.topic_read.mark.response",
          payload: {
            requestId,
            snapshot: forClient(mutation.snapshot),
            applied: mutation.applied,
            error: null,
          },
        };
      }
      case "workspace.topic_read.mark_all.request": {
        if (
          request.observedRevision !== undefined &&
          (workspaceId === undefined || mainAgentId === undefined)
        )
          return errorResponse(request, "Select a workspace and Main Control for this revision.");
        if (scopes.length === 0 && (workspaceId !== undefined || mainAgentId !== undefined)) {
          return errorResponse(request, "Workspace topic scope is unavailable.");
        }
        const snapshots = [];
        let applied = true;
        for (const scope of scopes) {
          const mutation = await options.store.markAll(guarded(scope), request);
          await publishMutation(options, mutation, request.observedRevision === undefined);
          applied &&= mutation.applied;
          snapshots.push(forClient(mutation.snapshot));
        }
        return {
          type: "workspace.topic_read.mark_all.response",
          payload: { requestId, snapshots, applied, error: null },
        };
      }
      case "workspace.topic_read.resolve_confirmation.request": {
        // Resolve only a confirmation already published in this scope's stored summary.
        const mutation = await options.store.resolveConfirmation(
          {
            workspaceId: selectedScope.workspaceId,
            mainAgentId: selectedScope.mainAgentId,
            epoch: null,
            canContinue: options.canContinue,
          },
          request.entryId,
        );
        await publishMutation(options, mutation, false);
        return {
          type: "workspace.topic_read.resolve_confirmation.response",
          payload: {
            requestId,
            snapshot: forClient(mutation.snapshot),
            applied: mutation.changed,
            error: null,
          },
        };
      }
    }
  } catch (error) {
    options.onError?.(error);
    return errorResponse(request, "Could not access workspace topic read state.");
  }
}

async function publishMutation(
  options: TopicReadRequestOptions,
  mutation: Awaited<ReturnType<TopicReadStateStore["mark"]>>,
  shouldReconcileAttention: boolean,
): Promise<void> {
  const { snapshot } = mutation;
  try {
    if (mutation.changed)
      options.emitUpdated?.({ type: "workspace.topic_read.updated", payload: { snapshot } });
    if (mutation.applied && shouldReconcileAttention) {
      await options.reconcileFinishedAttention?.(snapshot);
    }
  } catch (error) {
    options.onError?.(error);
  }
}

function errorResponse(request: TopicReadRequest, error: string): TopicReadResponse {
  const { requestId } = request;
  switch (request.type) {
    case "workspace.topic_read.get_state.request":
      return {
        type: "workspace.topic_read.get_state.response",
        payload: { requestId, snapshot: null, error },
      };
    case "workspace.topic_read.mark.request":
      return {
        type: "workspace.topic_read.mark.response",
        payload: { requestId, snapshot: null, applied: false, error },
      };
    case "workspace.topic_read.mark_all.request":
      return {
        type: "workspace.topic_read.mark_all.response",
        payload: { requestId, snapshots: [], applied: false, error },
      };
    case "workspace.topic_read.resolve_confirmation.request":
      return {
        type: "workspace.topic_read.resolve_confirmation.response",
        payload: { requestId, snapshot: null, applied: false, error },
      };
  }
}

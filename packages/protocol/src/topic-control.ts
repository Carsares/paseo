import { z } from "zod";
import type { AgentPermissionRequest, AgentPermissionResponse } from "./agent-types.js";

const id = z.string().min(1).max(512);
const topicKey = id.regex(/^(?!\*$)/);
const revision = z.number().int().nonnegative();
const timestamp = z.iso.datetime();
const cursor = z.string().min(1).max(2048);
const preview = z.string().max(4096);
const artifactKind = z.enum(["file", "diff", "screenshot"]);
const artifactImage = z.object({
  mimeType: z.enum(["image/png", "image/jpeg"]),
  dataBase64: z
    .string()
    .min(1)
    .max(128 * 1024),
});
const workspaceScope = { workspaceId: id, mainAgentId: id };
const recipient = { targetServerId: id, targetAgentId: id };

export const TopicControlScopeSchema = z.object({
  ...workspaceScope,
  topicKey,
  taskId: id.optional(),
  rootMessageId: id.optional(),
});
export const TopicControlTurnSchema = z.object({
  ...recipient,
  turnId: id,
  sessionGeneration: id,
});
export const TopicControlEvidenceRefSchema = TopicControlTurnSchema.extend({
  evidenceId: id,
  evidenceRevision: revision,
});
const target = { ...TopicControlScopeSchema.shape, delegationId: id };
const expectedTurn = { expectedTurnId: id, expectedSessionGeneration: id };
const clientAction = { ...target, clientMessageId: id };
const intent = z.enum(["queue", "steer", "interrupt_confirmed"]);

const conclusionSource = {
  delegationId: id,
  turn: TopicControlTurnSchema,
  verificationGaps: z.array(preview).max(16),
};
const conclusionContent = {
  ...conclusionSource,
  evidenceRef: TopicControlEvidenceRefSchema,
  preview: preview.optional(),
};
export const TopicControlConclusionSchema = z.discriminatedUnion("resultKind", [
  z.object({ ...conclusionContent, resultKind: z.literal("final_body") }),
  z.object({ ...conclusionContent, resultKind: z.literal("turn_summary") }),
  z.object({ ...conclusionContent, resultKind: z.literal("report_summary") }),
  z.object({ ...conclusionSource, resultKind: z.literal("missing") }),
  z.object({ ...conclusionSource, resultKind: z.literal("unverified") }),
]);

export const TopicControlInputReceiptSchema = z.object({
  operationId: id,
  clientMessageId: id,
  delegationId: id,
  recipient: z.object(recipient),
  deliveryState: z.enum([
    "queued",
    "delivered",
    "effective",
    "failed",
    "withdrawn",
    "stale",
    "unknown",
  ]),
  reason: preview.optional(),
  turn: TopicControlTurnSchema.optional(),
  evidence: TopicControlEvidenceRefSchema.optional(),
  revision,
  updatedAt: timestamp,
});

const permissionAction = {
  id,
  label: z.string().min(1).max(256),
  behavior: z.enum(["allow", "deny"] satisfies AgentPermissionResponse["behavior"][]),
  variant: z.enum(["primary", "secondary", "danger"]).optional(),
  intent: z.enum(["implement", "implement_resume", "dismiss"]).optional(),
};
const permissionIdentity = {
  delegationId: id,
  turn: TopicControlTurnSchema,
  // Same ID as agent_permission_request.request.id; never a provider-internal ID.
  sourceRequestId: id,
  revision,
  requestedAt: timestamp,
};
const permissionRequestShape = {
  id,
  provider: id,
  name: id,
  kind: z.enum([
    "tool",
    "plan",
    "question",
    "mode",
    "other",
  ] satisfies AgentPermissionRequest["kind"][]),
  title: preview.optional(),
  description: preview.optional(),
  // The host supplies only the input fields needed to render this request.
  input: z.record(z.string(), z.unknown()).optional(),
  detail: z.never().optional(),
  metadata: z.never().optional(),
  suggestions: z.never().optional(),
};
export const TopicControlPermissionViewSchema = z.discriminatedUnion("visibility", [
  z.object({
    ...permissionIdentity,
    visibility: z.literal("status_only"),
    request: z.never().optional(),
    actions: z.never().optional(),
    decision: z.never().optional(),
    resolvedAt: z.never().optional(),
    state: z.enum(["pending", "resolving", "resolved", "expired", "unknown"]),
  }),
  z.object({
    ...permissionIdentity,
    visibility: z.literal("actionable"),
    state: z.literal("pending"),
    request: z.object(permissionRequestShape),
    decision: z.never().optional(),
    resolvedAt: z.never().optional(),
    actions: z
      .array(
        z.discriminatedUnion("scope", [
          z.strictObject({ ...permissionAction, scope: z.literal("request") }),
          z.strictObject({
            ...permissionAction,
            scope: z.literal("session"),
            scopeSummary: preview,
          }),
        ]),
      )
      .min(1)
      .max(16),
  }),
  z.object({
    ...permissionIdentity,
    visibility: z.literal("decision"),
    request: z.never().optional(),
    actions: z.never().optional(),
    state: z.literal("resolved"),
    decision: z.enum(["allow", "deny"] satisfies AgentPermissionResponse["behavior"][]),
    resolvedAt: timestamp,
  }),
]);

export const TopicControlReportCoverageSchema = z.object({
  revision,
  required: revision,
  received: revision,
  reports: z
    .array(
      z.object({
        delegationId: id,
        recipient: z.object(recipient).optional(),
        state: z.enum([
          "pending",
          "received",
          "blocked",
          "empty",
          "ended_without_report",
          "cancelled",
        ]),
        evidenceRef: TopicControlEvidenceRefSchema.optional(),
        // Same normalized key as the original report in the main agent's conversation.
        sourceMessageId: z.string().min(1).optional(),
        artifacts: z
          .array(
            z.object({ kind: artifactKind, label: id, evidenceRef: TopicControlEvidenceRefSchema }),
          )
          .max(3)
          .optional(),
      }),
    )
    .max(32),
});
const acceptanceTarget = {
  decisionItemId: id,
  decisionRevision: revision,
  delivery: TopicControlEvidenceRefSchema,
};
export const TopicControlAcceptanceSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("not_requested") }),
  z.object({ ...acceptanceTarget, state: z.literal("awaiting_acceptance") }),
  z.object({ ...acceptanceTarget, state: z.literal("accepted"), resolvedAt: timestamp }),
  z.object({ ...acceptanceTarget, state: z.literal("changes_requested"), resolvedAt: timestamp }),
]);
export const TopicControlViewSchema = z.object({
  scope: TopicControlScopeSchema,
  revision,
  delegations: z
    .array(
      z.object({
        delegationId: id,
        recipient: z.object(recipient),
        state: z.enum([
          "queued",
          "running",
          "waiting_permission",
          "completed",
          "failed",
          "stopped",
          "unknown",
        ]),
        turn: TopicControlTurnSchema.optional(),
        conclusion: TopicControlConclusionSchema.optional(),
      }),
    )
    .max(32),
  inputs: z.array(TopicControlInputReceiptSchema).max(32),
  permissions: z.array(TopicControlPermissionViewSchema).max(32),
  milestones: z
    .array(
      z.object({
        delegationId: id,
        turn: TopicControlTurnSchema,
        observedAt: timestamp,
        summary: preview,
        evidenceRef: TopicControlEvidenceRefSchema,
        phase: z
          .string()
          .max(64)
          .regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/)
          .optional(),
      }),
    )
    .max(16),
  reportCoverage: TopicControlReportCoverageSchema,
  acceptance: TopicControlAcceptanceSchema,
  currentSpecialistDelivery: z
    .object({
      mainTurn: TopicControlTurnSchema,
      delegationId: id,
      turn: TopicControlTurnSchema,
      conclusion: TopicControlConclusionSchema,
    })
    .optional(),
});
export const TopicControlSnapshotSchema = z.object({
  ...workspaceScope,
  snapshotEpoch: id,
  revision,
  topics: z.array(TopicControlViewSchema).max(32),
  nextCursor: cursor.nullable(),
  unlocatedPermissions: z
    .array(z.object({ ...recipient, sourceRequestId: id }))
    .max(32)
    .optional(),
});

function request<const T extends string, S extends z.ZodRawShape>(type: T, shape: S) {
  return z.object({ ...shape, type: z.literal(type), requestId: id });
}
function response<const T extends string, S extends z.ZodRawShape>(type: T, shape: S) {
  return z.object({ type: z.literal(type), payload: z.object({ ...shape, requestId: id }) });
}
function failure<const T extends string>(status: T) {
  return z.object({ status: z.literal(status), reason: preview.optional() });
}

export const WorkspaceTopicControlListRequestSchema = request(
  "workspace.topic.control.list.request",
  {
    ...workspaceScope,
    topicKey: topicKey.optional(),
    cursor: cursor.optional(),
  },
);
export const WorkspaceTopicControlListResponseSchema = response(
  "workspace.topic.control.list.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({ status: z.literal("ok"), snapshot: TopicControlSnapshotSchema }),
      failure("stale_cursor"),
      failure("denied"),
      failure("unavailable"),
    ]),
  },
);

export const WorkspaceTopicControlTargetResolveRequestSchema = request(
  "workspace.topic.control.target.resolve.request",
  {
    ...TopicControlScopeSchema.shape,
    intent,
    explicitDelegationId: id.optional(),
  },
);
export const WorkspaceTopicControlTargetResolveResponseSchema = response(
  "workspace.topic.control.target.resolve.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("resolved"),
        scope: TopicControlScopeSchema,
        delegationId: id,
        recipient: z.object(recipient),
        routeRevision: id,
        allowedIntents: z.array(intent).min(1).max(3),
        turn: TopicControlTurnSchema.optional(),
      }),
      failure("target_changed"),
      failure("unavailable"),
      failure("denied"),
    ]),
  },
);

const inputIdentity = { ...clientAction, routeRevision: id };
const inputText = z.string().max(64 * 1024);
export const WorkspaceTopicControlInputRequestSchema = z.discriminatedUnion("intent", [
  request("workspace.topic.control.input.request", {
    ...inputIdentity,
    intent: z.literal("queue"),
    expectedTurnId: z.never().optional(),
    expectedSessionGeneration: z.never().optional(),
    queuedOperationId: z.never().optional(),
    text: inputText,
    images: z
      .array(
        z.object({
          data: z
            .string()
            .min(1)
            .max(2 * 1024 * 1024),
          mimeType: z.string().min(1).max(128),
        }),
      )
      .min(1)
      .max(4)
      .optional(),
  }),
  request("workspace.topic.control.input.request", {
    ...inputIdentity,
    ...expectedTurn,
    intent: z.literal("steer"),
    queuedOperationId: z.never().optional(),
    images: z.never().optional(),
    text: inputText.min(1),
  }),
  request("workspace.topic.control.input.request", {
    ...inputIdentity,
    ...expectedTurn,
    intent: z.literal("interrupt_confirmed"),
    text: z.never().optional(),
    images: z.never().optional(),
    queuedOperationId: id,
  }),
]);

export const WorkspaceTopicControlInputResponseSchema = response(
  "workspace.topic.control.input.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({ status: z.literal("accepted"), receipt: TopicControlInputReceiptSchema }),
      failure("steer_unavailable"),
      failure("target_changed"),
      failure("conflict"),
      failure("denied"),
      failure("unavailable"),
      z.object({
        status: z.literal("unknown"),
        receipt: TopicControlInputReceiptSchema.optional(),
      }),
    ]),
  },
);

export const WorkspaceTopicControlStopRequestSchema = request(
  "workspace.topic.control.stop.request",
  {
    ...clientAction,
    ...expectedTurn,
    confirmed: z.literal(true),
  },
);
const stopReceipt = {
  operationId: id,
  clientMessageId: id,
  delegationId: id,
  turn: TopicControlTurnSchema,
  revision,
  updatedAt: timestamp,
};
export const WorkspaceTopicControlStopResponseSchema = response(
  "workspace.topic.control.stop.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({ ...stopReceipt, status: z.literal("accepted") }),
      z.object({
        ...stopReceipt,
        status: z.literal("stopped"),
        evidence: TopicControlEvidenceRefSchema,
      }),
      failure("stale"),
      failure("denied"),
      failure("conflict"),
      z.object({ status: z.literal("unknown"), receipt: z.object(stopReceipt).optional() }),
    ]),
  },
);

export const WorkspaceTopicControlWithdrawRequestSchema = request(
  "workspace.topic.control.withdraw.request",
  {
    ...clientAction,
    queuedOperationId: id,
    expectedRevision: revision,
  },
);
export const WorkspaceTopicControlWithdrawResponseSchema = response(
  "workspace.topic.control.withdraw.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({ status: z.literal("withdrawn"), receipt: TopicControlInputReceiptSchema }),
      z.object({ status: z.literal("already_withdrawn"), receipt: TopicControlInputReceiptSchema }),
      z.object({ status: z.literal("too_late"), receipt: TopicControlInputReceiptSchema }),
      failure("stale"),
      failure("denied"),
      failure("conflict"),
      z.object({
        status: z.literal("unknown"),
        receipt: TopicControlInputReceiptSchema.optional(),
      }),
    ]),
  },
);

export const WorkspaceTopicControlEvidenceGetRequestSchema = request(
  "workspace.topic.control.evidence.get.request",
  {
    ...target,
    ...TopicControlEvidenceRefSchema.shape,
    cursor: cursor.optional(),
  },
);
export const WorkspaceTopicControlEvidenceGetResponseSchema = response(
  "workspace.topic.control.evidence.get.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("ok"),
        scope: TopicControlScopeSchema,
        delegationId: id,
        evidenceRef: TopicControlEvidenceRefSchema,
        content: z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("body"), text: z.string().max(64 * 1024) }),
          z.object({
            kind: z.literal("summary"),
            text: preview,
            verificationGaps: z.array(preview).max(16),
          }),
          z.object({
            kind: z.literal("entries"),
            entries: z
              .array(
                z.object({
                  label: id,
                  text: preview,
                  kind: artifactKind.optional(),
                  image: artifactImage.optional(),
                }),
              )
              .max(32),
          }),
        ]),
        nextCursor: cursor.nullable(),
      }),
      failure("unavailable"),
      failure("denied"),
    ]),
  },
);

// The host maps the published action and answers to the existing AgentPermissionResponse.
// Do not accept provider permission patches or echo the request's input back to the host.
export const WorkspaceTopicControlPermissionRespondRequestSchema = request(
  "workspace.topic.control.permission.respond.request",
  {
    ...clientAction,
    ...TopicControlTurnSchema.shape,
    sourceRequestId: id,
    expectedRevision: revision,
    actionId: id,
    response: z.never().optional(),
    updatedInput: z.never().optional(),
    updatedPermissions: z.never().optional(),
    answers: z
      .array(z.strictObject({ questionId: id, value: preview }))
      .max(16)
      .optional(),
  },
);
const permissionSettlement = {
  decision: z.enum(["allow", "deny"] satisfies AgentPermissionResponse["behavior"][]),
  resolvedAt: timestamp,
  revision,
};
export const WorkspaceTopicControlPermissionRespondResponseSchema = response(
  "workspace.topic.control.permission.respond.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({ status: z.literal("applied"), ...permissionSettlement }),
      z.object({ status: z.literal("already_resolved"), ...permissionSettlement }),
      failure("stale"),
      failure("denied"),
      failure("conflict"),
      failure("unknown"),
    ]),
  },
);

export const WorkspaceTopicControlSubscriptionSetRequestSchema = request(
  "workspace.topic.control.subscription.set.request",
  {
    ...workspaceScope,
    subscriptionId: id,
    active: z.boolean(),
  },
);
const topicControlReadableAccess = z.enum(["read_only", "write"]);
export const WorkspaceTopicControlSubscriptionSetResponseSchema = response(
  "workspace.topic.control.subscription.set.response",
  {
    result: z.discriminatedUnion("status", [
      z.object({
        status: z.literal("ok"),
        ...workspaceScope,
        subscriptionId: id,
        active: z.boolean(),
        access: topicControlReadableAccess.optional(),
        snapshotEpoch: id,
        revision,
      }),
      failure("denied"),
      failure("unavailable"),
    ]),
  },
);
const subscriptionUpdateScope = {
  ...workspaceScope,
  subscriptionId: id,
  snapshotEpoch: id,
  revision,
};
const topicControlAccess = z.enum(["none", ...topicControlReadableAccess.options]);
export type TopicControlAccess = z.infer<typeof topicControlAccess>;

export const WorkspaceTopicControlUpdatedMessageSchema = z.object({
  type: z.literal("workspace.topic.control.updated"),
  payload: z.union([
    z.object({
      ...subscriptionUpdateScope,
      topicKey,
      change: z.discriminatedUnion("kind", [
        z.object({
          kind: z.literal("refresh"),
          delegationIds: z.array(id).max(32).optional(),
          operationIds: z.array(id).max(32).optional(),
          sourceRequestIds: z.array(id).max(32).optional(),
        }),
        z.object({ kind: z.literal("removed") }),
      ]),
    }),
    z.object({
      ...subscriptionUpdateScope,
      // This addresses the entire subscription. Its revision does not order access changes.
      topicKey: z.literal("*"),
      change: z.object({
        kind: z.literal("access_changed"),
        access: topicControlAccess,
        delegationIds: z.never().optional(),
        operationIds: z.never().optional(),
        sourceRequestIds: z.never().optional(),
      }),
    }),
  ]),
});

// Zod's type discriminator also accepts a nested discriminated union. All branches
// here share the same wire tag, so inbound dispatch still exposes one logical RPC.
export const workspaceTopicControlRequests = [
  WorkspaceTopicControlListRequestSchema,
  WorkspaceTopicControlTargetResolveRequestSchema,
  WorkspaceTopicControlInputRequestSchema,
  WorkspaceTopicControlStopRequestSchema,
  WorkspaceTopicControlWithdrawRequestSchema,
  WorkspaceTopicControlEvidenceGetRequestSchema,
  WorkspaceTopicControlPermissionRespondRequestSchema,
  WorkspaceTopicControlSubscriptionSetRequestSchema,
] as const;

export const workspaceTopicControlOutbound = [
  WorkspaceTopicControlListResponseSchema,
  WorkspaceTopicControlTargetResolveResponseSchema,
  WorkspaceTopicControlInputResponseSchema,
  WorkspaceTopicControlStopResponseSchema,
  WorkspaceTopicControlWithdrawResponseSchema,
  WorkspaceTopicControlEvidenceGetResponseSchema,
  WorkspaceTopicControlPermissionRespondResponseSchema,
  WorkspaceTopicControlSubscriptionSetResponseSchema,
  WorkspaceTopicControlUpdatedMessageSchema,
] as const;

export type TopicControlScope = z.infer<typeof TopicControlScopeSchema>;
export type TopicControlTurn = z.infer<typeof TopicControlTurnSchema>;
export type TopicControlEvidenceRef = z.infer<typeof TopicControlEvidenceRefSchema>;
export type TopicControlConclusion = z.infer<typeof TopicControlConclusionSchema>;
export type TopicControlInputReceipt = z.infer<typeof TopicControlInputReceiptSchema>;
export type TopicControlPermissionView = z.infer<typeof TopicControlPermissionViewSchema>;
export type TopicControlReportCoverage = z.infer<typeof TopicControlReportCoverageSchema>;
export type TopicControlAcceptance = z.infer<typeof TopicControlAcceptanceSchema>;
export type TopicControlView = z.infer<typeof TopicControlViewSchema>;
export type TopicControlSnapshot = z.infer<typeof TopicControlSnapshotSchema>;
export type WorkspaceTopicControlUpdatedMessage = z.infer<
  typeof WorkspaceTopicControlUpdatedMessageSchema
>;
export type WorkspaceTopicControlRequest = z.infer<(typeof workspaceTopicControlRequests)[number]>;
export type WorkspaceTopicControlOutbound = z.infer<(typeof workspaceTopicControlOutbound)[number]>;

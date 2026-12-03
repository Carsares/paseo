import { z } from "zod";

export const AgentReportStatusSchema = z.enum(["completed", "blocked"]);
export const AgentReportKindSchema = z.enum(["confirmation", "proposal", "finding"]);
export type AgentReportKind = z.infer<typeof AgentReportKindSchema>;
/** Optional classification for blocked reports. */
export const AgentReportBlockerCategorySchema = z.enum(["technical", "clarification", "redline"]);
export type AgentReportBlockerCategory = z.infer<typeof AgentReportBlockerCategorySchema>;

export const AgentReportSummarySchema = z
  .array(
    z.object({
      text: z.string().min(1),
      evidence: z.string().min(1),
    }),
  )
  .max(3);

/** Semantic provenance, independent of provider envelopes and timeline presentation. */
export const AgentMessageSchema = z.object({
  event: z.enum(["message", "finished", "errored", "permission-required", "closed"]),
  sender: z.object({
    id: z.string().min(1),
    serverId: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
  }),
  text: z.string(),
  reportStatus: AgentReportStatusSchema.optional(),
  reportCorrelationId: z.string().min(1).optional(),
  reportKind: AgentReportKindSchema.optional(),
  reportCreatedAt: z.iso.datetime().optional(),
  reportLastActiveAt: z.iso.datetime().optional(),
  blockerCategory: AgentReportBlockerCategorySchema.optional(),
  reportSummary: AgentReportSummarySchema.optional(),
  escalateToParent: z.boolean().optional(),
  taskId: z.string().min(1).optional(),
  rootMessageId: z.string().min(1).optional(),
});

export type AgentMessage = z.infer<typeof AgentMessageSchema>;

import { z } from "zod";
import { PluginIdSchema } from "./plugin-config.js";

export const MentionIdentitySchema = z.enum(["user", "bot"]);
export const MentionDeliveryPolicySchema = z.enum([
  "always_confirm",
  "group_or_external_confirm",
  "preview_only",
]);
export const MentionOperatorNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);

export const MentionAttachmentMetadataSchema = z.object({
  contactId: z.string().min(1).max(512),
  displayName: z.string().min(1).max(256),
  channel: z.string().min(1).max(64),
  targetType: z.enum(["person", "group"]),
  pluginId: PluginIdSchema,
  operator: MentionOperatorNameSchema,
  identity: MentionIdentitySchema.optional(),
  subtitle: z.string().max(512).optional(),
  deliveryPolicy: MentionDeliveryPolicySchema.optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});
export type MentionAttachmentMetadata = z.infer<typeof MentionAttachmentMetadataSchema>;
export type MentionIdentity = z.infer<typeof MentionIdentitySchema>;
export type MentionDeliveryPolicy = z.infer<typeof MentionDeliveryPolicySchema>;

export const MentionCandidateSchema = MentionAttachmentMetadataSchema.extend({
  identities: z.array(MentionIdentitySchema),
});
export type MentionCandidate = z.infer<typeof MentionCandidateSchema>;

export const MentionSearchInputSchema = z.object({
  query: z.string().max(256),
  source: z.string().min(1).max(128).optional(),
  live: z.boolean().optional(),
});
export type MentionSearchInput = z.infer<typeof MentionSearchInputSchema>;

export const MentionSearchResultSchema = z.object({
  candidates: z.array(MentionCandidateSchema),
  matchedSourcePrefix: z.boolean(),
});
export type MentionSearchResult = z.infer<typeof MentionSearchResultSchema>;

export const MentionOperatorInputSchema = z.object({
  pluginId: PluginIdSchema,
  operator: MentionOperatorNameSchema,
  grantToken: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  dryRun: z.boolean(),
  confirm: z.boolean(),
  identity: MentionIdentitySchema.optional(),
  input: z.unknown(),
});
export type MentionOperatorInput = z.infer<typeof MentionOperatorInputSchema>;

export const MentionOperatorResultSchema = z.object({
  status: z.enum(["preview", "executed"]),
  data: z.unknown(),
});
export type MentionOperatorResult = z.infer<typeof MentionOperatorResultSchema>;

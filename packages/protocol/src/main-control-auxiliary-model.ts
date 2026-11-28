import { z } from "zod";

export const MainControlAuxiliaryModelConfigSchema = z.object({
  provider: z.string().max(128).optional(),
  model: z.string().max(256).optional(),
  fastRouteEnabled: z.boolean().optional(),
  reportSummaryEnabled: z.boolean().optional(),
});

const MainControlRouteInputSchema = z.object({
  workspaceId: z.string().min(1),
  mainAgentId: z.string().min(1),
  draftVersion: z.string().min(1),
  text: z.string(),
  parts: z.array(z.string()).optional(),
  topicId: z.string().min(1).optional(),
  explicitTarget: z.boolean().optional(),
  hasAttachments: z.boolean().optional(),
});

export const MainControlRecommendRouteRequestSchema = MainControlRouteInputSchema.extend({
  type: z.literal("workspace.main_control.recommend_route.request"),
  requestId: z.string().min(1),
});

// This frame releases an outstanding request; it has no reply of its own.
export const MainControlCancelRouteMessageSchema = z.object({
  type: z.literal("workspace.main_control.recommend_route.cancel"),
  requestId: z.string().min(1),
});

export const MainControlRouteRecommendationSchema = z.object({
  target: z.object({ kind: z.enum(["topic", "agent"]), id: z.string().min(1) }),
  title: z.string().min(1),
  reason: z.string().min(1),
});

export const MainControlRecommendRouteResponseSchema = z.object({
  type: z.literal("workspace.main_control.recommend_route.response"),
  payload: z.object({
    requestId: z.string().min(1),
    draftVersion: z.string().min(1),
    recommendations: z.array(MainControlRouteRecommendationSchema).max(2),
  }),
});

export type MainControlAuxiliaryModelConfig = z.infer<typeof MainControlAuxiliaryModelConfigSchema>;
export type MainControlRouteInput = z.infer<typeof MainControlRouteInputSchema>;
export type MainControlRouteRecommendation = z.infer<typeof MainControlRouteRecommendationSchema>;
export type MainControlRouteResponse = z.infer<
  typeof MainControlRecommendRouteResponseSchema
>["payload"];

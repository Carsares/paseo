import type { z } from "zod";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { AgentProvider } from "../agent-sdk-types.js";
import type { PaseoToolPolicy } from "../hierarchy-policy.js";

export class PaseoToolInputError extends Error {
  readonly status = 400;

  constructor(
    message: string,
    readonly issues?: z.ZodError["issues"],
  ) {
    super(message);
    this.name = "PaseoToolInputError";
  }
}

export interface PaseoToolExecutionContext {
  signal?: AbortSignal;
  sendUpdate?: (update: PaseoToolResult) => void;
}

export interface PaseoToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface PaseoToolConfig {
  title?: string;
  description?: string;
  inputSchema?: z.ZodRawShape | z.ZodType;
  outputSchema?: z.ZodRawShape;
}

export interface PaseoToolDefinition extends PaseoToolConfig {
  name: string;
  description: string;
  handler: (input: unknown, context: PaseoToolExecutionContext) => Promise<PaseoToolResult>;
}

export interface PaseoToolCatalog {
  tools: ReadonlyMap<string, PaseoToolDefinition>;
  getTool(name: string): PaseoToolDefinition | undefined;
  executeTool(
    name: string,
    input: unknown,
    context?: PaseoToolExecutionContext,
  ): Promise<PaseoToolResult>;
}

export interface PaseoToolCallerPermissions {
  depth: number;
  labels?: Record<string, string>;
  readOnlyReview: boolean;
  hidden: boolean;
  provider: AgentProvider;
  modeId?: string | null;
  effectiveOptions: ProviderOptions;
}

export interface PaseoToolRuntimeContext {
  launchCallerPermissions?: PaseoToolCallerPermissions;
  callerAgentId?: string;
  verifiedCallerAgentId?: string;
  paseoToolPolicy?: PaseoToolPolicy;
  enableVoiceTools?: boolean;
  voiceOnly?: boolean;
}

export type PaseoToolCatalogFactory = (
  context: PaseoToolRuntimeContext,
) => PaseoToolCatalog | Promise<PaseoToolCatalog>;

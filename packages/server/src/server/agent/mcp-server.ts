import { McpServer, Server } from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  JSONRPCRequest,
  Result,
  ServerContext,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

import { addModelVisibleStructuredContent } from "./tools/paseo-tool-serialization.js";
import {
  createPaseoToolCatalog,
  isRetiredDecisionTool,
  type PaseoToolHostDependencies,
} from "./tools/paseo-tools.js";
import { PaseoToolInputError, type PaseoToolCatalog, type PaseoToolResult } from "./tools/types.js";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

const serverInfo = { name: "agent-mcp", version: "2.0.0" };

class AgentMcpProtocolServer extends Server {
  constructor(private readonly catalog: PaseoToolCatalog) {
    super(serverInfo);
  }

  protected override _wrapHandler(
    method: string,
    handler: (request: JSONRPCRequest, context: ServerContext) => Promise<Result>,
  ): (request: JSONRPCRequest, context: ServerContext) => Promise<Result> {
    if (method !== "tools/call") return super._wrapHandler(method, handler);
    // Keep the SDK's wire validation around the compatibility path, and its
    // original dispatch for registered tools and ordinary unknown names.
    return super._wrapHandler(method, async (request, context) => {
      const name = request.params?.name;
      if (typeof name !== "string" || !isRetiredDecisionTool(name)) {
        return handler(request, context);
      }
      try {
        return toMcpToolResult(
          await this.catalog.executeTool(name, request.params?.arguments, {
            signal: context.mcpReq.signal,
          }),
        );
      } catch (error) {
        if (!(error instanceof PaseoToolInputError)) throw error;
        return { isError: true, content: [{ type: "text", text: error.message }] };
      }
    });
  }
}

class AgentMcpServer extends McpServer {
  override readonly server: Server;

  constructor(catalog: PaseoToolCatalog) {
    super(serverInfo);
    this.server = new AgentMcpProtocolServer(catalog);
  }
}

function toMcpToolResult(result: PaseoToolResult): CallToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  return {
    content: modelVisibleResult.content as CallToolResult["content"],
    ...(modelVisibleResult.structuredContent !== undefined
      ? {
          structuredContent:
            modelVisibleResult.structuredContent as CallToolResult["structuredContent"],
        }
      : {}),
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

export async function createAgentMcpServer(options: AgentMcpServerOptions): Promise<McpServer> {
  const catalog = createPaseoToolCatalog(options);
  const server = new AgentMcpServer(catalog);

  for (const tool of catalog.tools.values()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // Paseo declares tool schemas through the `zod` root entry; the SDK types
        // its input schema through the `zod/v4` core entry. Both are the same zod
        // runtime, but the two entry points carry distinct type identities, so a
        // single narrowing cast is required at this boundary.
        inputSchema: tool.inputSchema as StandardSchemaWithJSON,
      },
      async (args: unknown, context?: ServerContext) =>
        toMcpToolResult(
          await catalog.executeTool(tool.name, args, { signal: context?.mcpReq?.signal }),
        ),
    );
  }

  return server;
}

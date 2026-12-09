// SPDX-License-Identifier: AGPL-3.0-or-later
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  callTool,
  describeTools,
  type ToolContext,
  type ToolDef,
} from './registry.js';
import type { SafetyConfig } from './safety.js';

export interface McpServerOptions {
  name: string;
  version: string;
  instructions: string;
  tools: readonly ToolDef[];
  /** Used to decide which tools to list. */
  safety: SafetyConfig;
  /**
   * Builds the context for one call: the portal client holding THAT
   * caller's credential. stdio returns the same one every time; a
   * remote transport builds it from the request.
   */
  context: () => ToolContext | Promise<ToolContext>;
}

/**
 * The MCP server object, transport not yet attached. Connect it to a
 * StdioServerTransport or to an HTTP transport.
 */
export function createMcpServer(opts: McpServerOptions): Server {
  const server = new Server(
    { name: opts.name, version: opts.version },
    { capabilities: { tools: {} }, instructions: opts.instructions },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: describeTools(opts.tools, opts.safety),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    return callTool(opts.tools, await opts.context(), name, args ?? {});
  });
  return server;
}

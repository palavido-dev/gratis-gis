// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Transport-free tool registry.
 *
 * A tool is defined once, with a zod schema. The JSON Schema the
 * client sees is generated from that schema, so the two cannot
 * disagree and nested inputs carry their real shape. Nothing in this
 * file or the tool files knows about stdio or HTTP: a transport
 * builds a ToolContext for each call (its own portal client, with that
 * caller's credential) and hands the call to `callTool`. The stdio
 * entry point does that once per process; a remote endpoint does it
 * per request.
 *
 * Tools stay thin facades over portal-api routes. They never read the
 * database, and they never skip a route: every check the portal makes
 * (sharing, geo limit, boundary clip, own-rows scope) happens because
 * the call goes through the same HTTP surface as any other client.
 */
import { z } from 'zod';
import type { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { PortalClient } from './portal-client.js';
import {
  assertToolAllowed,
  formatToolError,
  visibleTools,
  type SafetyConfig,
} from './safety.js';
import type { ToolResult } from './results.js';

export interface ToolContext {
  portal: PortalClient;
  safety: SafetyConfig;
}

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  /** Short human title; clients show it in confirmation prompts. */
  title: string;
  description: string;
  input: S;
  annotations: ToolAnnotations;
  /** True for tools that change portal state. Must match WRITE_TOOLS. */
  write?: boolean;
  run(ctx: ToolContext, args: z.infer<S>): Promise<ToolResult>;
}

export function defineTool<S extends z.ZodType>(def: ToolDef<S>): ToolDef {
  return def as unknown as ToolDef;
}

export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** JSON Schema for a tool's input, generated from its zod schema. */
export function inputJsonSchema(schema: z.ZodType): Tool['inputSchema'] {
  const json = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  delete json.$schema;
  return json as Tool['inputSchema'];
}

/** The tools a caller may see, as the MCP `tools/list` answer. */
export function describeTools(
  defs: readonly ToolDef[],
  safety: SafetyConfig,
): Tool[] {
  return visibleTools(defs, safety).map((d) => ({
    name: d.name,
    title: d.title,
    description: d.description,
    inputSchema: inputJsonSchema(d.input),
    annotations: { title: d.title, ...d.annotations },
  }));
}

function formatZodError(name: string, err: z.ZodError): string {
  const lines = err.issues.map((i) => {
    const where = i.path.length > 0 ? i.path.join('.') : '(arguments)';
    return `- ${where}: ${i.message}`;
  });
  return `Invalid arguments for ${name}:\n${lines.join('\n')}`;
}

/** Run one tool call. Never throws: failures come back as isError results. */
export async function callTool(
  defs: readonly ToolDef[],
  ctx: ToolContext,
  name: string,
  rawArgs: unknown,
): Promise<ToolResult> {
  try {
    assertToolAllowed(name, ctx.safety);
    const def = defs.find((d) => d.name === name);
    if (!def) throw new Error(`Unknown tool: ${name}`);
    const parsed = def.input.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return {
        content: [{ type: 'text', text: formatZodError(name, parsed.error) }],
        isError: true,
      };
    }
    return await def.run(ctx, parsed.data);
  } catch (err) {
    return {
      content: [{ type: 'text', text: formatToolError(err) }],
      isError: true,
    };
  }
}

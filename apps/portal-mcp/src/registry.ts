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
  /** Tests set this: a request outside the tool's `calls` then fails. */
  checkCalls?: boolean;
}

/** Does a request line match a declared `METHOD /api/path/:param` call? */
export function matchesDeclaredCall(declared: string, method: string, path: string): boolean {
  const [dm, dp] = declared.split(' ') as [string, string];
  if (dm !== method) return false;
  const want = dp.split('/');
  const got = (path.split('?')[0] ?? '').split('/');
  return want.length === got.length && want.every((w, i) => w.startsWith(':') || w === got[i]);
}

/** Thrown, and never turned into a tool result, when a tool asks for a route it did not declare. */
export class UndeclaredCallError extends Error {}

function checkedPortal(portal: PortalClient, def: ToolDef, remote: boolean): PortalClient {
  const declared = (remote ? (def.remoteCalls ?? def.calls) : def.calls) ?? [];
  const check = (method: string, path: string) => {
    if (!declared.some((d) => matchesDeclaredCall(d, method, path))) {
      throw new UndeclaredCallError(`Tool ${def.name} called ${method} ${path}, which it does not declare in calls.`);
    }
  };
  return {
    baseUrl: portal.baseUrl,
    get: (p) => (check('GET', p), portal.get(p)),
    getWithHeaders: (p) => (check('GET', p), portal.getWithHeaders(p)),
    getPublic: (p) => (check('GET', p), portal.getPublic(p)),
    post: (p, b) => (check('POST', p), portal.post(p, b)),
    webUrl: (p) => portal.webUrl(p),
  };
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
  /**
   * Every portal route this tool asks for, as `METHOD /api/path` with
   * `:name` for a changing segment. Tests refuse a request the tool did
   * not declare, and the API's own test checks that an assistant may
   * reach each declared route. Add one when the tool needs a new route.
   */
  calls?: readonly string[];
  /** When set, the remote endpoint calls these instead of `calls`. */
  remoteCalls?: readonly string[];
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
    const runCtx = ctx.checkCalls ? { ...ctx, portal: checkedPortal(ctx.portal, def, ctx.safety.remote === true) } : ctx;
    return await def.run(runCtx, parsed.data);
  } catch (err) {
    if (err instanceof UndeclaredCallError) throw err;
    return {
      content: [{ type: 'text', text: formatToolError(err) }],
      isError: true,
    };
  }
}

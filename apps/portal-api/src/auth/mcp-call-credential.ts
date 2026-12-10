// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The credential the assistant endpoint uses for the calls its tools
 * make into the portal's own read routes.
 *
 * The assistant's `ggo_` token is checked once, at /api/mcp, and goes
 * no further. Each tool call then reaches an ordinary controller route
 * (so sharing, geo limits, boundary clips and own-rows scope all run)
 * carrying one of these instead. It names one grant, one person, one
 * org and one address, lives half a minute, and is accepted only on a
 * handler marked @McpReadable(), only for GET. The request still runs
 * as that person, rebuilt from the database each time, so it never
 * reads more than they can read at that moment.
 */

export const MCP_CALL_PREFIX = 'ggmcp.';
export const MCP_CALL_TTL_MS = 30_000;
export const MCP_CALL_KEY_LABEL = 'mcp-call-credential-v1';
const MAX_LENGTH = 4096;

export type McpCallCap = 'read' | 'create' | 'edit';

/**
 * What each kind of call credential may do, in one place. `read` has no
 * entry: it is GET on @McpReadable() routes (or a public route, as nobody).
 * A credential passes a route only when the route's marker names the same
 * cap, so a create credential can never pass a route of another cap.
 * Adding a cap (for example editing) is one entry here, one marker in
 * mcp-decorators.ts, and the route-table test.
 */
export const CAP_RULES: Readonly<
  Record<Exclude<McpCallCap, 'read'>, { methods: readonly string[]; scope: string; orgFlag: 'assistantCreateEnabled' | 'assistantEditEnabled' }>
> = {
  create: { methods: ['POST'], scope: 'mcp:create', orgFlag: 'assistantCreateEnabled' },
  edit: { methods: ['POST'], scope: 'mcp:edit', orgFlag: 'assistantEditEnabled' },
};

export interface McpCallClaims {
  /** What this credential may do: read routes (GET), the create door or the edit door (POST). */
  cap: McpCallCap;
  /** Grant the call belongs to. */
  gid: string;
  /** Person the call runs as. */
  uid: string;
  /** Org the grant belongs to. */
  org: string;
  /** Expiry, ms since epoch. */
  exp: number;
}

function mac(key: Buffer, body: string): Buffer {
  return createHmac('sha256', key).update(`mcp-call.v1.${body}`).digest();
}

export function signMcpCallCredential(claims: McpCallClaims, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${MCP_CALL_PREFIX}${body}.${mac(key, body).toString('base64url')}`;
}

/** Cheap shape check, done before any crypto. */
export function looksLikeMcpCallCredential(value: string): boolean {
  return value.length <= MAX_LENGTH && /^ggmcp\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

/** The assistant's own access token, which only /api/mcp may see. */
export function looksLikeMcpAccessToken(value: string): boolean {
  return /^ggo_[A-Za-z0-9_-]{43}$/.test(value);
}

export function verifyMcpCallCredential(
  value: unknown,
  key: Buffer,
  now = Date.now(),
): McpCallClaims | null {
  if (typeof value !== 'string' || !looksLikeMcpCallCredential(value)) return null;
  const rest = value.slice(MCP_CALL_PREFIX.length);
  const dot = rest.indexOf('.');
  const body = rest.slice(0, dot);
  const given = Buffer.from(rest.slice(dot + 1), 'base64url');
  const expected = mac(key, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const c = parsed as Partial<McpCallClaims> | null;
  if (
    !c ||
    typeof c.gid !== 'string' ||
    (c.cap !== 'read' && c.cap !== 'create' && c.cap !== 'edit') ||
    typeof c.uid !== 'string' ||
    typeof c.org !== 'string' ||
    typeof c.exp !== 'number'
  ) {
    return null;
  }
  if (c.exp < now) return null;
  return { cap: c.cap, gid: c.gid, uid: c.uid, org: c.org, exp: c.exp };
}

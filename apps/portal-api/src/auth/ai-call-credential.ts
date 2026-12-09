// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The credential the portal's own assistant uses for the calls its
 * tools make into the portal's read routes.
 *
 * A signed-in person asks a question at an address. The assistant loop
 * then reaches ordinary controller routes over loopback, so sharing,
 * geo limits, boundary clips and own-rows scope all run. Each of those
 * requests carries one of these instead of the person's own login
 * (which is never forwarded). It names one person, one org, one address
 * and one turn, lives half a minute, and is accepted only on a handler
 * marked @McpReadable(), only for GET, only from this process.
 *
 * It has its own prefix, its own key label and its own MAC domain, so a
 * `ggmcp.` value never verifies here and the reverse. There is no grant
 * row to bind to, so liveness is the member check on every call.
 */

export const AI_CALL_PREFIX = 'ggai.';
export const AI_CALL_TTL_MS = 30_000;
export const AI_CALL_KEY_LABEL = 'ai-call-credential-v1';
const MAX_LENGTH = 4096;

export interface AiCallClaims {
  /** Person the call runs as. */
  uid: string;
  /** Org the person belongs to. */
  org: string;
  /** The address the person's own request arrived at, lower case. */
  host: string;
  /** Turn id, for audit. */
  tid: string;
  /** Expiry, ms since epoch. */
  exp: number;
}

function mac(key: Buffer, body: string): Buffer {
  return createHmac('sha256', key).update(`ai-call.v1.${body}`).digest();
}

export function signAiCallCredential(claims: AiCallClaims, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${AI_CALL_PREFIX}${body}.${mac(key, body).toString('base64url')}`;
}

/** Cheap shape check, done before any crypto. */
export function looksLikeAiCallCredential(value: string): boolean {
  return value.length <= MAX_LENGTH && /^ggai\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

export function verifyAiCallCredential(
  value: unknown,
  key: Buffer,
  now = Date.now(),
): AiCallClaims | null {
  if (typeof value !== 'string' || !looksLikeAiCallCredential(value)) return null;
  const rest = value.slice(AI_CALL_PREFIX.length);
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
  const c = parsed as Partial<AiCallClaims> | null;
  if (
    !c ||
    typeof c.uid !== 'string' ||
    typeof c.org !== 'string' ||
    typeof c.host !== 'string' ||
    typeof c.tid !== 'string' ||
    typeof c.exp !== 'number'
  ) {
    return null;
  }
  if (c.exp < now) return null;
  return { uid: c.uid, org: c.org, host: c.host, tid: c.tid, exp: c.exp };
}

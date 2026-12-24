// SPDX-License-Identifier: AGPL-3.0-or-later
import type { IncomingMessage } from 'node:http';

import { parseAllowedOrigins } from '../common/cors.js';
import { forwardedHost, normalizeHost } from '../common/tenant-host.js';

/**
 * Whether a WebSocket upgrade may proceed, judged by its Origin header.
 *
 * Browsers always send Origin on an upgrade, so a page on another site
 * is refused unless its origin is listed in CORS_ALLOWED_ORIGINS. A call
 * with no Origin header (a script, not a browser) is allowed: the
 * single-use ticket is what authorises it.
 */
export function websocketOriginOk(
  req: Pick<IncomingMessage, 'headers'> | undefined,
  allowed: string[] = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS),
): boolean {
  const raw = req?.headers?.origin;
  const origin = Array.isArray(raw) ? raw[0] : raw;
  if (origin === undefined || origin === '') return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (allowed.includes(parsed.origin)) return true;
  const host = forwardedHost(req ?? {}) || normalizeHost(req?.headers?.host);
  return host !== '' && parsed.host.toLowerCase() === host;
}

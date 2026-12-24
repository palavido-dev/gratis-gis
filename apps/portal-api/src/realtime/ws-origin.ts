// SPDX-License-Identifier: AGPL-3.0-or-later
import type { IncomingMessage } from 'node:http';

import { parseAllowedOrigins } from '../common/cors.js';
import { forwardedHost } from '../common/tenant-host.js';

/**
 * Whether a WebSocket upgrade may proceed, judged by its Origin header.
 *
 * Browsers always send Origin on an upgrade, so a page on another site
 * is refused unless its origin is listed in CORS_ALLOWED_ORIGINS. A call
 * with no Origin header (a script, not a browser) is allowed: the
 * single-use ticket is what authorises it.
 *
 * The page must come from the address the proxy says it was asked for
 * (X-Forwarded-Host). Ports are ignored, because the proxy forwards the
 * host name without one (a NAS on a custom port, a Tailscale name), and a
 * different site has a different name anyway. When the proxy sends no
 * forwarded host the request cannot be judged, so it is allowed; the
 * ticket still applies.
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
  const forwarded = forwardedHost(req ?? {});
  if (forwarded === '') return true;
  return hostName(forwarded) === parsed.hostname.toLowerCase();
}

/** A host with any port removed (IPv6 literals keep their brackets). */
function hostName(host: string): string {
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  return host.split(':')[0] ?? host;
}

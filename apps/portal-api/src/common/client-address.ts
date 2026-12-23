// SPDX-License-Identifier: AGPL-3.0-or-later
import type { NextFunction, Request, Response } from 'express';

import { parseIntEnv } from './env.js';

/**
 * Which address is "the client".
 *
 * Shipped topology: the browser talks to Caddy, Caddy appends the
 * address it saw to X-Forwarded-For, and portal-api trusts exactly that
 * one hop (Express `trust proxy` = 1), so `req.ip` is the rightmost
 * entry, the one Caddy wrote. Anything the caller put further left is
 * never believed.
 *
 * Behind an extra reverse proxy (a WAF such as an Azure Application
 * Gateway, a load balancer, a corporate gateway) Caddy sees the proxy's
 * address, not the person's. The operator tells both ends how many
 * proxies sit in front of Caddy:
 * - `TRUSTED_PROXY_CIDRS` (Caddy): the addresses those proxies connect
 *   from. Caddy keeps their X-Forwarded-For and appends the proxy to it.
 * - `TRUSTED_PROXY_HOPS` (this process): how many proxies that is. The
 *   trusted chain grows by that many, so `req.ip` is the entry the
 *   outermost proxy wrote.
 *
 * Both are off by default, which is exactly the old behaviour. Counting
 * hops from the right (and not trusting "everything") means a forged
 * header on the far left still gets a caller nothing.
 */

/** Largest number of proxies in front of Caddy that we accept. */
export const MAX_TRUSTED_PROXY_HOPS = 5;

/** Proxies in front of Caddy, from `TRUSTED_PROXY_HOPS` (default 0). */
export function trustedProxyHops(): number {
  const n = parseIntEnv('TRUSTED_PROXY_HOPS', 0, { min: 0 });
  return Math.min(n, MAX_TRUSTED_PROXY_HOPS);
}

/** The value for Express `trust proxy`: Caddy plus the proxies in front of it. */
export function trustProxySetting(): number {
  return 1 + trustedProxyHops();
}

/**
 * Some proxies write the client as `203.0.113.7:51234` (Azure
 * Application Gateway does) or `[2001:db8::1]:51234`. Express cannot
 * read that as an address. Takes the port off one entry; anything else
 * is returned unchanged.
 */
export function stripPort(entry: string): string {
  const e = entry.trim();
  const bracketed = /^\[([0-9a-fA-F:.]+)\](?::\d{1,5})?$/.exec(e);
  if (bracketed) return bracketed[1]!;
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(e);
  if (v4) return v4[1]!;
  return e;
}

/** X-Forwarded-For with the port taken off every entry. */
export function stripForwardedPorts(header: string): string {
  return header
    .split(',')
    .map(stripPort)
    .filter((p) => p.length > 0)
    .join(', ');
}

/**
 * Express middleware, installed only when proxies sit in front of
 * Caddy: takes the ports off X-Forwarded-For so `req.ip` and every
 * rate limit key on the plain address.
 */
export function normalizeForwardedFor() {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const raw = req.headers['x-forwarded-for'];
    if (typeof raw === 'string' && raw.includes(':')) {
      req.headers['x-forwarded-for'] = stripForwardedPorts(raw);
    }
    next();
  };
}

/**
 * The client address read from the right of X-Forwarded-For, past the
 * proxies in front of Caddy, for code that reads the header itself.
 * Falls back to `req.ip`. Same trust as `req.ip` once configured.
 */
export function clientAddress(req: Pick<Request, 'headers' | 'ip' | 'socket'>): string {
  const fwd = req.headers['x-forwarded-for'];
  const raw = Array.isArray(fwd) ? fwd.join(',') : fwd;
  if (typeof raw === 'string' && raw.length > 0) {
    const parts = raw
      .split(',')
      .map(stripPort)
      .filter((p) => p.length > 0);
    const at = parts.length - 1 - trustedProxyHops();
    const pick = parts[Math.max(at, 0)];
    if (pick) return pick;
  }
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}

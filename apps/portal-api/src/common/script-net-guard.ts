// SPDX-License-Identifier: AGPL-3.0-or-later
import { isIPv4 } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

/**
 * Requests that come straight from the script network.
 *
 * User-written scripts reach this process directly (not through the
 * edge proxy), so two things the proxy normally guarantees do not hold
 * for them: the forwarded address is whatever the caller wrote, and the
 * routes the edge hides are reachable. This middleware restores both.
 * For a request whose connection comes from the script network it
 *
 * 1. answers 404 on the operator, internal and metrics routes, and
 * 2. replaces any forwarded address with the connection's own address,
 *    so rate limits and audit records see the real caller.
 *
 * Nothing changes for any other caller, and nothing is guarded unless
 * SCRIPT_NET_CIDR is set (comma separated ranges). The shipped production
 * compose file sets it to the script executor's pinned address. It has no
 * default, because a Docker-assigned network elsewhere could share any
 * range and the edge proxy would then be treated as a script.
 */
const HIDDEN_PREFIXES = ['/api/operator', '/api/internal', '/metrics'];

type Range = { base: number; mask: number };

function ip4ToInt(a: string): number {
  return a.split('.').reduce((n, p) => ((n << 8) | Number(p)) >>> 0, 0);
}

export function parseScriptNets(raw: string | undefined): Range[] {
  const text = (raw ?? '').trim();
  if (text === '' || text.toLowerCase() === 'none') return [];
  const out: Range[] = [];
  for (const part of text.split(',')) {
    const [addr, bitsText] = part.trim().split('/');
    const bits = bitsText === undefined ? 32 : Number(bitsText);
    if (!addr || !isIPv4(addr) || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    out.push({ base: (ip4ToInt(addr) & mask) >>> 0, mask });
  }
  return out;
}

export function peerInScriptNet(addr: string | undefined, nets: Range[]): boolean {
  if (!addr || nets.length === 0) return false;
  const a = addr.trim().toLowerCase().replace(/^::ffff:/, '');
  if (!isIPv4(a)) return false;
  const n = ip4ToInt(a);
  return nets.some((r) => ((n & r.mask) >>> 0) === r.base);
}

function isHiddenPath(url: string): boolean {
  let path = url.split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    return true;
  }
  path = path.toLowerCase().replace(/\/{2,}/g, '/');
  return HIDDEN_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

export function scriptNetGuard(rawCidr: string | undefined = process.env.SCRIPT_NET_CIDR) {
  const nets = parseScriptNets(rawCidr);
  return (req: Request, res: Response, next: NextFunction): void => {
    const peer = req.socket?.remoteAddress;
    if (!peerInScriptNet(peer, nets)) return next();
    if (isHiddenPath(req.originalUrl ?? req.url)) {
      res.status(404).json({ statusCode: 404, message: 'Not Found' });
      return;
    }
    req.headers['x-forwarded-for'] = peer!.replace(/^::ffff:/i, '');
    next();
  };
}

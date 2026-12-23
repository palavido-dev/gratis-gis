// SPDX-License-Identifier: AGPL-3.0-or-later
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { requestIdOf } from './public-error.js';
import { routeTemplate, tileKindOf } from '../metrics/http-labels.js';

/**
 * One JSON line per finished request, written to stdout, so a log
 * shipper (Azure Monitor agent, Fluent Bit, Promtail) can pick it up
 * from the container output and a SIEM can read it.
 *
 * What a line holds: time, request id, user id, org id, role, how the
 * caller proved who they are, method, the route template, status,
 * duration, client address and user agent.
 *
 * What it never holds: the URL, the query string, headers other than
 * the user agent, or any body. The route is the template Express
 * matched (`/api/items/:id`), so an id, a password sent as a query
 * parameter, a presigned URL signature or an API key in a path cannot
 * reach the output. A request that matched no route is logged as
 * `unmatched` for the same reason.
 *
 * Off unless REQUEST_LOG is 1, true, on or json. See
 * docs/operations/request-log.md.
 */

export const REQUEST_LOG_TYPE = 'http_request';
const MAX_USER_AGENT = 200;
const SKIPPED_ROUTES = new Set(['/health', '/metrics']);

export interface RequestLogOptions {
  /** Write a line. Defaults to one line on stdout. */
  write?: (line: string) => void;
  /** Also log tile requests. They are the bulk of the volume on a busy map. */
  includeTiles?: boolean;
  now?: () => Date;
}

export function requestLogEnabled(raw = process.env.REQUEST_LOG): boolean {
  return /^(1|true|on|json|yes)$/i.test((raw ?? '').trim());
}

export function requestLogIncludesTiles(raw = process.env.REQUEST_LOG_TILES): boolean {
  // Tiles are logged unless the operator turns them off.
  return !/^(0|false|off|no)$/i.test((raw ?? '').trim());
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
}

interface LoggedUser {
  id?: unknown;
  orgId?: unknown;
  orgRole?: unknown;
  authKind?: unknown;
}

export function requestLogRecord(
  req: Request,
  res: Pick<Response, 'statusCode'>,
  durationMs: number,
  at: Date,
): Record<string, unknown> {
  const user = (req as Request & { user?: LoggedUser }).user;
  const signedIn = typeof user?.id === 'string';
  return {
    time: at.toISOString(),
    type: REQUEST_LOG_TYPE,
    requestId: requestIdOf(req),
    userId: signedIn ? user.id : null,
    orgId: typeof user?.orgId === 'string' ? user.orgId : null,
    role: typeof user?.orgRole === 'string' ? user.orgRole : null,
    authKind: signedIn ? (typeof user?.authKind === 'string' ? user.authKind : 'jwt') : 'anonymous',
    method: (req.method ?? '').toUpperCase().slice(0, 10),
    route: routeTemplate(req),
    status: res.statusCode,
    durationMs: Math.round(durationMs * 10) / 10,
    // req.ip follows the trusted-proxy setting in main.ts, the same
    // address the rate limits use.
    clientIp: (req.ip ?? req.socket?.remoteAddress ?? '').replace(/^::ffff:/, ''),
    userAgent: cleanText(req.headers?.['user-agent'], MAX_USER_AGENT),
  };
}

export function requestLogMiddleware(options: RequestLogOptions = {}): RequestHandler {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const includeTiles = options.includeTiles ?? requestLogIncludesTiles();
  const now = options.now ?? (() => new Date());
  return (req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        const route = routeTemplate(req);
        if (SKIPPED_ROUTES.has(route)) return;
        if (!includeTiles && tileKindOf(route)) return;
        const ms = Number(process.hrtime.bigint() - start) / 1e6;
        write(JSON.stringify(requestLogRecord(req, res, ms, now())));
      } catch {
        // A logging fault must never touch the response.
      }
    };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  };
}

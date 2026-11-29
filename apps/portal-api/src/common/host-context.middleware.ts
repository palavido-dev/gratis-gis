// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { PrismaService } from '../prisma/prisma.service.js';
import { classifyHost, forwardedHost, hostRoutingEnabled, runWithHost } from './tenant-host.js';
import { runAsSystem } from './tenant-context.js';

/** How long a looked-up slug is believed. */
export const HOST_CACHE_MS = 30_000;
/** Bound on remembered slugs; the cache is cleared when it is reached. */
const HOST_CACHE_MAX = 5_000;

export type HostOrg = { id: string; slug: string; state: string };

/**
 * Organization states whose address answers. Any other state (setting
 * up, closing, deleted, or a name this code does not know) answers as
 * if the address did not exist, so a new state fails closed.
 */
const SERVING_STATES = new Set(['active', 'trial']);

/** Paths that are not for any org: probes and the control plane's own interface. */
export function isHostExemptPath(path: string): boolean {
  return (
    path === '/health' ||
    path.startsWith('/health/') ||
    path === '/api/health' ||
    path.startsWith('/api/operator/') ||
    path === '/metrics'
  );
}

/**
 * Looks up the org behind a slug. Cached for 30 seconds, so a busy
 * tenant costs one read now and then, and a changed state reaches
 * every replica within that time.
 */
@Injectable()
export class HostOrgResolver {
  private readonly cache = new Map<string, { at: number; org: HostOrg | null }>();

  constructor(private readonly prisma: PrismaService) {}

  async resolve(slug: string): Promise<HostOrg | null> {
    const hit = this.cache.get(slug);
    if (hit && Date.now() - hit.at < HOST_CACHE_MS) return hit.org;
    const row = await runAsSystem('host-resolve', () =>
      this.prisma.organization.findFirst({
        where: { slug },
        select: { id: true, slug: true, state: true },
      }),
    );
    const org: HostOrg | null = row ? { id: row.id, slug: row.slug, state: row.state } : null;
    if (this.cache.size >= HOST_CACHE_MAX) this.cache.clear();
    this.cache.set(slug, { at: Date.now(), org });
    return org;
  }

  /** Forget everything (tests, and callers that just changed an org). */
  clear(): void {
    this.cache.clear();
  }
}

/**
 * Names the org for every request from the address it was sent to,
 * and refuses a request whose address names no org that may be served.
 *
 * - Not an address of an org (`app.`, `auth.`, the bare base domain, a
 *   stranger's host, or no forwarded host at all): 404.
 * - An org that is being set up or is gone: 404, the same answer as
 *   an unknown name, so an address does not tell a caller which slugs
 *   exist.
 * - A suspended org: 403 with `org_suspended`.
 *
 * The rest of the request then runs with the host org in a per-request
 * store (tenant-host.ts), which the sign-in guard and the public
 * routes read. Does nothing unless address routing is on.
 */
@Injectable()
export class HostContextMiddleware implements NestMiddleware {
  private readonly log = new Logger(HostContextMiddleware.name);

  constructor(private readonly resolver: HostOrgResolver) {}

  use(req: Request, res: Response, next: NextFunction): void {
    if (!hostRoutingEnabled() || isHostExemptPath(req.path)) {
      // Make sure work started here never inherits a host from an
      // outer store (a test calling the app in-process, for one).
      runWithHost(null, next);
      return;
    }
    const kind = classifyHost(forwardedHost(req));
    // The one thing the shared address `app.<base>` answers: the
    // organization finder. It holds no tenant data.
    if (
      kind.kind === 'reserved' &&
      kind.label === 'app' &&
      req.method === 'POST' &&
      req.path === '/api/public/org-finder'
    ) {
      runWithHost(null, next);
      return;
    }
    if (kind.kind !== 'tenant') {
      notFound(res);
      return;
    }
    this.resolver.resolve(kind.slug).then(
      (org) => {
        if (org && org.state === 'suspended') {
          res.status(403).json({
            statusCode: 403,
            code: 'org_suspended',
            message: 'This organization is suspended.',
          });
          return;
        }
        if (!org || !SERVING_STATES.has(org.state)) {
          notFound(res);
          return;
        }
        runWithHost({ slug: org.slug, orgId: org.id, host: kind.host }, next);
      },
      (err: unknown) => {
        this.log.error(
          `Could not look up the organization for a request: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(503).json({ statusCode: 503, message: 'Try again in a moment.' });
      },
    );
  }
}

function notFound(res: Response): void {
  res.status(404).json({ statusCode: 404, message: 'Not found' });
}

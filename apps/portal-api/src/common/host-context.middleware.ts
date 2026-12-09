// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { NextFunction, Request, Response } from 'express';

import { PrismaService } from '../prisma/prisma.service.js';
import { classifyHost, forwardedHost, hostRoutingEnabled, runWithHost } from './tenant-host.js';
import { normalizeCustomHostname } from './custom-domain.js';
import { runAsAnonymous, runAsSystem } from './tenant-context.js';
import { ORG_STATES, orgStateAllows, type OrgStateName } from '../org-state/org-state.js';

/** How long a looked-up slug is believed. */
export const HOST_CACHE_MS = 30_000;
/** Bound on remembered slugs; the least recently used goes first. */
const HOST_CACHE_MAX = 5_000;
/**
 * Names that matched no org get their own small, short-lived memory. A
 * wildcard certificate answers any label, so random names cost one
 * lookup each; they must not push real orgs out of the main cache.
 */
export const HOST_MISS_MS = 5_000;
const HOST_MISS_MAX = 1_000;

export type HostOrg = { id: string; slug: string; state: string };

/**
 * Whether an address answers for an org in this state. It follows the
 * one state table (org-state.ts): an address answers when the state
 * lets someone sign in (a suspended org's admins may) or lets the
 * public read. Setting up and being deleted allow neither, and a name
 * this code does not know is refused too, so a new state fails closed.
 * Which routes may then be used is the request guard's decision, not
 * this one.
 */
export function addressAnswersFor(state: string): boolean {
  if (!(ORG_STATES as readonly string[]).includes(state)) return false;
  const s = state as OrgStateName;
  return orgStateAllows(s, 'signin', { isAdmin: true }) || orgStateAllows(s, 'public');
}

/** Paths that are not for any org: probes and the control plane's own interface. */
export function isHostExemptPath(path: string): boolean {
  return (
    path === '/health' ||
    path.startsWith('/health/') ||
    path === '/api/health' ||
    path.startsWith('/api/operator/') ||
    path === '/api/internal/tls-ask' ||
    // Public images read through the storage address (STORAGE_MODE=external).
    // That address is not an org, and the route serves only public kinds.
    path.startsWith('/api/storage/public/') ||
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
  private readonly cache = new Map<string, { at: number; org: HostOrg }>();
  private readonly misses = new Map<string, number>();
  private readonly customCache = new Map<string, { at: number; org: HostOrg }>();
  private readonly customMisses = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  async resolve(slug: string): Promise<HostOrg | null> {
    const now = Date.now();
    const hit = this.cache.get(slug);
    if (hit && now - hit.at < HOST_CACHE_MS) {
      // Move to the newest end so a busy org is the last to go.
      this.cache.delete(slug);
      this.cache.set(slug, hit);
      return hit.org;
    }
    const missAt = this.misses.get(slug);
    if (missAt !== undefined && now - missAt < HOST_MISS_MS) return null;
    const row = await runAsSystem('host-resolve', async () =>
      await this.prisma.organization.findFirst({
        where: { slug },
        select: { id: true, slug: true, state: true },
      }),
    );
    if (!row) {
      this.cache.delete(slug);
      this.misses.delete(slug);
      this.misses.set(slug, Date.now());
      trim(this.misses, HOST_MISS_MAX);
      return null;
    }
    const org: HostOrg = { id: row.id, slug: row.slug, state: row.state };
    this.misses.delete(slug);
    this.cache.delete(slug);
    this.cache.set(slug, { at: Date.now(), org });
    trim(this.cache, HOST_CACHE_MAX);
    return org;
  }

  /**
   * What is already known about a custom hostname, without a query:
   * the org, null for a name recently found unclaimed, undefined when
   * nothing is remembered.
   */
  peekCustom(hostname: string): HostOrg | null | undefined {
    const now = Date.now();
    const hit = this.customCache.get(hostname);
    if (hit && now - hit.at < HOST_CACHE_MS) return hit.org;
    const missAt = this.customMisses.get(hostname);
    if (missAt !== undefined && now - missAt < HOST_MISS_MS) return null;
    return undefined;
  }

  /**
   * Which org answers at a custom hostname, or null. Only a domain
   * that passed its DNS check answers (the SQL function enforces it).
   * Cached like slugs, with its own maps so a flood of random names
   * cannot push real entries out of either cache. A name another org
   * claims later is believed for at most 30 seconds on one replica.
   */
  async resolveCustom(hostname: string): Promise<HostOrg | null> {
    const now = Date.now();
    const hit = this.customCache.get(hostname);
    if (hit && now - hit.at < HOST_CACHE_MS) {
      this.customCache.delete(hostname);
      this.customCache.set(hostname, hit);
      return hit.org;
    }
    const missAt = this.customMisses.get(hostname);
    if (missAt !== undefined && now - missAt < HOST_MISS_MS) return null;
    // Stamped as anonymous, not system: the lookup function refuses an
    // unstamped connection and the system stamp carries no context.
    const rows = await runAsAnonymous(async () =>
      await this.prisma.$queryRaw<Array<{ org_id: string; slug: string; state: string }>>(
        Prisma.sql`SELECT org_id, slug, state FROM gg_org_for_custom_host(${hostname})`,
      ),
    );
    const row = rows[0];
    if (!row) {
      this.customCache.delete(hostname);
      this.customMisses.delete(hostname);
      this.customMisses.set(hostname, Date.now());
      trim(this.customMisses, HOST_MISS_MAX);
      return null;
    }
    const org: HostOrg = { id: row.org_id, slug: row.slug, state: row.state };
    this.customMisses.delete(hostname);
    this.customCache.delete(hostname);
    this.customCache.set(hostname, { at: Date.now(), org });
    trim(this.customCache, HOST_CACHE_MAX);
    return org;
  }

  /** Forget everything (tests, and callers that just changed an org). */
  clear(): void {
    this.cache.clear();
    this.misses.clear();
    this.customCache.clear();
    this.customMisses.clear();
  }
}

/** Drop the oldest entries of an insertion-ordered map down to `max`. */
function trim(map: Map<string, unknown>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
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
 * - Read-only and suspended orgs: the address answers, and the request
 *   guard (org-state.guard.ts) applies what each state allows: a
 *   suspended org's admins can sign in and export, nobody else gets
 *   in, and its public pages read as not found.
 *
 * The rest of the request then runs with the host org in a per-request
 * store (tenant-host.ts), which the sign-in guard and the public
 * routes read. Does nothing unless address routing is on.
 */
@Injectable()
export class HostContextMiddleware implements NestMiddleware {
  private readonly log = new Logger(HostContextMiddleware.name);

  constructor(private readonly resolver: HostOrgResolver) {}

  private resolveOther(host: string): Promise<HostOrg | null> {
    // Only a plausible hostname reaches the database.
    const n = normalizeCustomHostname(host);
    if (!n.ok || n.hostname !== host) return Promise.resolve(null);
    return this.resolver.resolveCustom(host);
  }

  use(req: Request, res: Response, next: NextFunction): void {
    // The whole path, not `req.path`: mounted under the global prefix,
    // Express may hand this middleware the path with the mount removed.
    const path = fullPath(req);
    if (!hostRoutingEnabled() || isHostExemptPath(path)) {
      // Make sure work started here never inherits a host from an
      // outer store (a test calling the app in-process, for one).
      runWithHost(null, next);
      return;
    }
    const kind = classifyHost(forwardedHost(req));
    // The two things the shared address `app.<base>` answers: the
    // organization finder, and a signed-in login's own list of
    // organizations. Neither holds tenant data.
    if (
      kind.kind === 'reserved' &&
      kind.label === 'app' &&
      ((req.method === 'POST' && path === '/api/public/org-finder') ||
        (req.method === 'GET' && path === '/api/org-memberships'))
    ) {
      runWithHost(null, next);
      return;
    }
    // A name outside the base domain may be an org's own address. The
    // lookup answers only for a domain whose DNS check passed.
    if (kind.kind !== 'tenant' && kind.kind !== 'other') {
      notFound(res);
      return;
    }
    const lookup =
      kind.kind === 'tenant' ? this.resolver.resolve(kind.slug) : this.resolveOther(kind.host);
    lookup.then(
      (org) => {
        if (!org || !addressAnswersFor(org.state)) {
          notFound(res);
          return;
        }
        runWithHost({ slug: org.slug, orgId: org.id, host: kind.host, custom: kind.kind === 'other' }, next);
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

function fullPath(req: Request): string {
  const url = typeof req.originalUrl === 'string' && req.originalUrl.length > 0 ? req.originalUrl : req.path;
  return url.split('?')[0] ?? '';
}

function notFound(res: Response): void {
  res.status(404).json({ statusCode: 404, message: 'Not found' });
}

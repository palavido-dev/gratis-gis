// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { lookup } from 'node:dns/promises';

import { RunAsSystem } from '../common/tenant-context.js';
import { isMultiTenant } from '../common/tenancy.js';
import { isPrivateOrLoopbackHost } from '../common/net-guards.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { KeycloakAdminService } from './keycloak-admin.service.js';
import { allowedOidcHosts } from './oidc-url.js';

/** What a host name answers right now. */
export type HostAnswer = 'public' | 'private' | 'unknown';

export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** The answer for one host. A name that does not answer is "unknown", never "private". */
export async function answerFor(host: string, resolve: Resolver = systemResolver): Promise<HostAnswer> {
  const bare = host.toLowerCase().replace(/\.+$/, '').replace(/^\[|\]$/g, '');
  if (allowedOidcHosts().has(bare)) return 'public';
  if (isPrivateOrLoopbackHost(bare)) return 'private';
  let addresses: string[];
  try {
    addresses = await resolve(bare);
  } catch {
    return 'unknown';
  }
  if (addresses.length === 0) return 'unknown';
  // One private answer beside public ones still counts as private.
  return addresses.some((a) => isPrivateOrLoopbackHost(a)) ? 'private' : 'public';
}

/** Consecutive "unknown" checks before the admin is told the check cannot run (hourly checks: 3 days). */
export const UNKNOWN_NOTICE_AFTER = 72;
/** Matching private answers before a hosted provider is turned off. */
export const PRIVATE_BEFORE_DISABLE = 2;

/**
 * Sign-in provider addresses are checked when an admin saves them, but
 * Keycloak looks the names up again on every sign-in. This re-checks them
 * every hour.
 *
 * - A name that answers a private address is reported (log and audit
 *   entry). On a single-organization install that is all: an organization
 *   may answer its own sign-in address privately inside its network for
 *   good reasons, and its sign-in is never turned off for it.
 * - On a hosted install the provider is turned off after two matching
 *   private answers in a row, unless it is an organization's only way in
 *   (provider-only sign-in), where the operator is told instead.
 * - A name that does not answer at all (a DNS outage, a timeout) never
 *   changes anything. After three days of that, the admin is told once.
 */
@Injectable()
export class ProviderAddressCheckService {
  private readonly log = new Logger(ProviderAddressCheckService.name);
  private readonly privateRuns = new Map<string, number>();
  private readonly unknownRuns = new Map<string, number>();

  constructor(
    private readonly keycloak: KeycloakAdminService,
    private readonly leader: LeaderElectionService,
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  @Cron('0 17 * * * *', { name: 'provider-address-check', timeZone: 'UTC' })
  @RunAsSystem('cron:provider-address-check')
  async handleCron(): Promise<void> {
    if (!this.leader.shouldRun() || !this.keycloak.isConfigured()) return;
    try {
      await this.check();
    } catch (err) {
      this.log.warn(`Sign-in address check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One pass. Returns the aliases turned off, for tests. */
  async check(resolve: Resolver = systemResolver, hosted: boolean = isMultiTenant()): Promise<string[]> {
    const turnedOff: string[] = [];
    const providers = await this.keycloak.listProviderAddresses();
    const seen = new Set(providers.map((p) => p.alias));
    for (const map of [this.privateRuns, this.unknownRuns]) {
      for (const alias of [...map.keys()]) if (!seen.has(alias)) map.delete(alias);
    }
    for (const provider of providers) {
      if (!provider.enabled) {
        this.privateRuns.delete(provider.alias);
        continue;
      }
      const hosts: string[] = [];
      for (const raw of provider.urls) {
        try {
          hosts.push(new URL(raw).hostname);
        } catch {
          // an address Keycloak itself could not use; not ours to judge
        }
      }
      const answers = await Promise.all([...new Set(hosts)].map(async (h) => ({ host: h, answer: await answerFor(h, resolve) })));
      const privateHost = answers.find((a) => a.answer === 'private');
      if (privateHost) {
        this.unknownRuns.delete(provider.alias);
        const runs = (this.privateRuns.get(provider.alias) ?? 0) + 1;
        this.privateRuns.set(provider.alias, runs);
        const onlyWayIn = await this.onlyWayIn(provider.alias);
        const disable = hosted && runs >= PRIVATE_BEFORE_DISABLE && !onlyWayIn;
        // Say it on the first sighting, and again once a day while it lasts.
        if (runs === 1 || runs % 24 === 0 || disable) {
          this.log.error(
            `Sign-in method '${provider.alias}' now points at a private address (${privateHost.host}).` +
              (disable ? ' It was turned off.' : onlyWayIn ? ' It is an organization\'s only way in, so it was left on.' : ' It was left on.'),
          );
          await this.record(provider.alias, disable ? 'turned_off' : 'private_address', privateHost.host, runs);
        }
        if (disable) {
          await this.keycloak.disableIdentityProvider(provider.alias);
          this.privateRuns.delete(provider.alias);
          turnedOff.push(provider.alias);
        }
        continue;
      }
      if (answers.some((a) => a.answer === 'unknown')) {
        // No answer says nothing about a private count; it is left as it was.
        const runs = (this.unknownRuns.get(provider.alias) ?? 0) + 1;
        this.unknownRuns.set(provider.alias, runs);
        if (runs === UNKNOWN_NOTICE_AFTER) {
          this.log.warn(`Could not check the address of sign-in method '${provider.alias}' for ${runs} hours in a row.`);
          await this.record(provider.alias, 'cannot_check', answers.find((a) => a.answer === 'unknown')!.host, runs);
        }
      } else {
        this.privateRuns.delete(provider.alias);
        this.unknownRuns.delete(provider.alias);
      }
    }
    return turnedOff;
  }

  private async onlyWayIn(alias: string): Promise<boolean> {
    const row = await this.prisma.organization.findFirst({
      where: { signInProviderOnly: alias },
      select: { id: true },
    });
    return row !== null;
  }

  private async record(alias: string, what: string, host: string, runs: number): Promise<void> {
    const org =
      (await this.prisma.organization.findFirst({ where: { signInProviderOnly: alias }, select: { id: true } })) ??
      (await this.prisma.organization.findFirst({ orderBy: { createdAt: 'asc' }, select: { id: true } }));
    if (!org) return;
    await this.audit.record({
      orgId: org.id,
      actorUserId: null,
      action: 'admin.security',
      targetType: 'sign_in_method',
      targetId: alias,
      outcome: what === 'turned_off' ? 'succeeded' : 'failed',
      detail: { check: what, host, runs },
    });
  }
}

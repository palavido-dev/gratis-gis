// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { lookup } from 'node:dns/promises';

import { RunAsSystem } from '../common/tenant-context.js';
import { isMultiTenant } from '../common/tenancy.js';
import { isPrivateOrLoopbackHost } from '../common/net-guards.js';
import { LeaderElectionService } from '../cron/leader-election.service.js';
import { operatorOrgId } from '../backup/operator-org.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdminAuditService } from './admin-audit.service.js';
import { KeycloakAdminService, type ProviderOwner } from './keycloak-admin.service.js';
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
 * - A name that answers a private address is reported: an audit entry and
 *   a notice, at most once a day while it lasts, and one more when it is
 *   over. A single-organization install is never turned off for it: an
 *   organization may answer its own sign-in address privately inside its
 *   network for good reasons.
 * - On a hosted install a method that belongs to an organization is also
 *   only reported, because the people of that organization may have no
 *   other way in. Only a method that Keycloak clearly says no organization
 *   is bound to is turned off, after two matching private answers in a
 *   row. If the owner could not be read (a failed or timed-out call, an
 *   unexpected answer, an empty organization value), it is only reported.
 * - A name that does not answer at all (a DNS outage, a timeout) never
 *   changes anything. After three days of that, the admin is told once.
 *
 * Notices go to the operator organization's admins (on a one-organization
 * install that is the organization's own admins) and, on a hosted install,
 * to the admins of the organization the method belongs to. An audit entry
 * is written only to the organization that owns the method, or to the
 * operator organization when none does; never to another organization.
 */
@Injectable()
export class ProviderAddressCheckService {
  private readonly log = new Logger(ProviderAddressCheckService.name);
  /**
   * Kept in this replica's memory only. After a change of leader the new one
   * starts counting again, so the two-in-a-row rule can take longer than two
   * hours. That only delays turning a method off.
   */
  private readonly privateRuns = new Map<string, number>();
  private readonly unknownRuns = new Map<string, number>();
  /** Methods an alert was sent for and that have not recovered yet. */
  private readonly alerted = new Set<string>();

  constructor(
    private readonly keycloak: KeycloakAdminService,
    private readonly leader: LeaderElectionService,
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly notifications: NotificationsService,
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
    for (const alias of [...this.alerted]) if (!seen.has(alias)) this.alerted.delete(alias);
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
        const owner = hosted ? await this.ownerOf(provider.owner) : null;
        // Hosted: only a method nobody is bound to may be turned off.
        const disable = hosted && runs >= PRIVATE_BEFORE_DISABLE && provider.owner.state === 'none';
        // First sighting, then once a day while it lasts (hourly runs).
        if (runs === 1 || runs % 24 === 0 || disable) {
          this.log.error(
            `Sign-in method '${provider.alias}' now points at a private address.` + (disable ? ' It was turned off.' : ' It was left on.'),
          );
          this.alerted.add(provider.alias);
          await this.tell('sign_in_address', provider.alias, privateHost.host, owner, runs, disable);
        }
        if (disable) {
          await this.keycloak.disableIdentityProvider(provider.alias);
          this.privateRuns.delete(provider.alias);
          this.alerted.delete(provider.alias);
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
          const owner = hosted ? await this.ownerOf(provider.owner) : null;
          await this.tell('sign_in_address_cannot_check', provider.alias, answers.find((a) => a.answer === 'unknown')!.host, owner, runs, false);
        }
        continue;
      }
      this.unknownRuns.delete(provider.alias);
      this.privateRuns.delete(provider.alias);
      if (this.alerted.delete(provider.alias)) {
        const owner = hosted ? await this.ownerOf(provider.owner) : null;
        await this.tell('sign_in_address_ok', provider.alias, hosts[0] ?? '', owner, 0, false);
      }
    }
    return turnedOff;
  }

  /** The organization a method is bound to, or null when it is not bound or that is not known. */
  private async ownerOf(owner: ProviderOwner): Promise<string | null> {
    if (owner.state !== 'bound') return null;
    const row = await this.prisma.organization.findFirst({ where: { slug: owner.slug }, select: { id: true } });
    return row?.id ?? null;
  }

  /**
   * Audit entry and notices for one event. The audit entry goes to the
   * owning organization, or to the operator organization when none owns the
   * method; there is no fallback to any other organization.
   */
  private async tell(
    kind: 'sign_in_address' | 'sign_in_address_cannot_check' | 'sign_in_address_ok',
    alias: string,
    host: string,
    ownerOrgId: string | null,
    runs: number,
    turnedOff: boolean,
  ): Promise<void> {
    try {
      const operator = await operatorOrgId(this.prisma);
      const auditOrg = ownerOrgId ?? operator;
      if (auditOrg) {
        await this.audit.record({
          orgId: auditOrg,
          actorUserId: null,
          action: 'admin.security',
          targetType: 'sign_in_method',
          targetId: alias,
          outcome: kind === 'sign_in_address_ok' || turnedOff ? 'succeeded' : 'failed',
          detail: { check: kind, host, runs },
        });
      }
      const orgs = new Set<string>();
      if (operator) orgs.add(operator);
      if (ownerOrgId) orgs.add(ownerOrgId);
      if (orgs.size === 0) return;
      const admins = await this.prisma.user.findMany({
        where: { orgRole: 'admin', deletedAt: null, orgId: { in: [...orgs] } },
        select: { id: true },
      });
      await this.notifications.notifyMany(
        admins.map((a) => a.id),
        'sign_in_address',
        { kind, alias, host, turnedOff },
      );
    } catch (err) {
      this.log.warn(`Could not send the sign-in address notice: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

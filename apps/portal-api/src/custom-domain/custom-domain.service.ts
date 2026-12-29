// SPDX-License-Identifier: AGPL-3.0-or-later
import { deliverableEmail } from '../auth/placeholder-email.js';
import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  HttpException,
  HttpStatus,
} from '@nestjs/common';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { normalizeCustomHostname, type CustomHostnameProblem } from '../common/custom-domain.js';
import { hostRoutingEnabled, tenantBaseDomain } from '../common/tenant-host.js';
import { runAsOrg } from '../common/tenant-context.js';
import { EmailTransport } from '../notifications/email-transport.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  challengeName,
  challengeValue,
  checkCustomDomain,
  checkLiveDomain,
  systemDns,
  type DnsCheckResult,
  type DnsLookup,
} from './dns-check.js';

export const DNS_LOOKUP = Symbol('DNS_LOOKUP');

/** Custom addresses one org may hold at a time. */
export const MAX_CUSTOM_DOMAINS = 5;
/** How long a verified address may keep failing its DNS check before it is let go. */
export const FAILING_GRACE_MS = 7 * 24 * 60 * 60_000;
/** Least time between two checks of one domain, so "Check now" cannot hammer DNS. */
export const CHECK_INTERVAL_MS = 5_000;

const PROBLEMS: Record<CustomHostnameProblem, string> = {
  empty: 'Enter the address you want to use, for example maps.example.org.',
  invalid: 'That is not a valid web address. Use only the name, for example maps.example.org.',
  ip_address: 'Use a name, not an IP address.',
  needs_subdomain:
    'Use a name with a prefix, such as maps.example.org. A bare domain like example.org cannot point at us.',
  reserved_domain: 'That address cannot be used.',
};

export interface CustomDomainView {
  id: string;
  hostname: string;
  state: string;
  /** What to put in DNS. */
  txtName: string;
  txtValue: string;
  cnameTarget: string;
  lastCheckedAt: string | null;
  lastError: string | null;
  verifiedAt: string | null;
  /** Live address whose DNS has been failing since this time, and when it will be released. */
  failingSince: string | null;
  releaseAt: string | null;
}

const CHECK_MESSAGES: Record<Exclude<DnsCheckResult, { ok: true }>['reason'], string> = {
  no_txt: 'The verification record was not found yet. DNS changes can take a few minutes.',
  wrong_txt: 'A verification record exists but its value does not match. Copy the value again.',
  no_route: 'The address does not point at us yet. Add the CNAME record shown above.',
  dns_error: 'DNS did not answer. Try again in a minute.',
};

@Injectable()
export class CustomDomainService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DNS_LOOKUP) private readonly dns: DnsLookup = systemDns(),
    @Optional() private readonly audit?: AdminAuditService,
    @Optional() private readonly mail?: EmailTransport,
  ) {}

  private readonly log = new Logger(CustomDomainService.name);

  /** Where the address must point: the org's own address under our domain. */
  private target(me: AuthUser): string {
    const base = tenantBaseDomain();
    if (!hostRoutingEnabled() || base === null) throw new NotFoundException();
    return `${me.orgSlug}.${base.split(':')[0]}`;
  }

  private view(me: AuthUser, row: {
    id: string; hostname: string; state: string; verifyToken: string;
    lastCheckedAt: Date | null; lastError: string | null; verifiedAt: Date | null; failingSince: Date | null;
  }): CustomDomainView {
    return {
      id: row.id,
      hostname: row.hostname,
      state: row.state,
      txtName: challengeName(row.hostname),
      txtValue: challengeValue(row.verifyToken),
      cnameTarget: this.target(me),
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      lastError: row.lastError,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      failingSince: row.failingSince?.toISOString() ?? null,
      releaseAt: row.failingSince ? new Date(row.failingSince.getTime() + FAILING_GRACE_MS).toISOString() : null,
    };
  }

  async list(me: AuthUser): Promise<CustomDomainView[]> {
    this.target(me);
    const rows = await this.prisma.orgCustomDomain.findMany({
      where: { orgId: me.orgId },
      orderBy: { createdAt: 'asc' },
      take: MAX_CUSTOM_DOMAINS + 5,
    });
    return rows.map((r) => this.view(me, r));
  }

  async add(me: AuthUser, input: string): Promise<CustomDomainView> {
    this.target(me);
    const n = normalizeCustomHostname(input);
    if (!n.ok) throw new BadRequestException(PROBLEMS[n.reason]);
    const count = await this.prisma.orgCustomDomain.count({ where: { orgId: me.orgId } });
    if (count >= MAX_CUSTOM_DOMAINS) {
      throw new BadRequestException(`An organization can have up to ${MAX_CUSTOM_DOMAINS} custom addresses.`);
    }
    const existing = await this.prisma.orgCustomDomain.findFirst({
      where: { orgId: me.orgId, hostname: n.hostname },
      select: { id: true },
    });
    if (existing) throw new ConflictException('That address is already on your list.');
    const row = await this.prisma.orgCustomDomain.create({
      data: { orgId: me.orgId, hostname: n.hostname, verifyToken: randomBytes(18).toString('hex') },
    });
    this.record(me, 'domain.add', row.id, 'succeeded', row.hostname);
    return this.view(me, row);
  }

  /** Run the DNS check now and save what it found. */
  async check(me: AuthUser, id: string): Promise<CustomDomainView> {
    const target = this.target(me);
    const row = await this.prisma.orgCustomDomain.findFirst({ where: { id, orgId: me.orgId } });
    if (!row) throw new NotFoundException();
    if (row.lastCheckedAt && Date.now() - row.lastCheckedAt.getTime() < CHECK_INTERVAL_MS) {
      throw new HttpException('Wait a few seconds before checking again.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const live = row.state === 'verified' || row.state === 'active';
    const result = await (live ? checkLiveDomain : checkCustomDomain)(this.dns, row.hostname, row.verifyToken, target);
    const now = new Date();
    if (live) {
      return this.view(me, await this.settleLive(row, result, now));
    }
    if (!result.ok) {
      const saved = await this.prisma.orgCustomDomain.update({
        where: { id: row.id },
        data: { lastCheckedAt: now, lastError: CHECK_MESSAGES[result.reason], state: 'pending' },
      });
      return this.view(me, saved);
    }
    try {
      const saved = await this.prisma.orgCustomDomain.update({
        where: { id: row.id },
        data: { state: 'verified', verifiedAt: now, lastCheckedAt: now, lastError: null },
      });
      this.record(me, 'domain.verify', row.id, 'succeeded', row.hostname);
      return this.view(me, saved);
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        // Another organization verified this name first.
        const saved = await this.prisma.orgCustomDomain.update({
          where: { id: row.id },
          data: {
            state: 'failed',
            lastCheckedAt: now,
            lastError: 'This address is already in use by another organization.',
          },
        });
        this.record(me, 'domain.verify', row.id, 'failed', row.hostname);
        return this.view(me, saved);
      }
      throw err;
    }
  }

  /**
   * Record one check of an address that is live (verified or active).
   * One failed lookup never takes it down. A definite failure (the
   * record is gone or points elsewhere) starts a clock; only a failure
   * that lasts past the grace period lets the name go, so a new owner
   * is not blocked for ever by a lapsed one. A DNS outage (`dns_error`)
   * proves nothing and changes no state.
   */
  async settleLive<
    R extends { id: string; orgId: string; state: string; hostname: string; failingSince: Date | null },
  >(row: R, result: DnsCheckResult, now: Date, mode: 'manual' | 'sweep' = 'manual') {
    if (result.ok) {
      return this.prisma.orgCustomDomain.update({
        where: { id: row.id },
        data: { lastCheckedAt: now, lastError: null, failingSince: null },
      });
    }
    if (result.reason === 'dns_error') {
      return this.prisma.orgCustomDomain.update({
        where: { id: row.id },
        data: { lastCheckedAt: now, lastError: CHECK_MESSAGES.dns_error },
      });
    }
    const wasFailing = Boolean(row.failingSince);
    const since = row.failingSince ?? now;
    const lapsed = now.getTime() - since.getTime() >= FAILING_GRACE_MS;
    const saved = await this.prisma.orgCustomDomain.update({
      where: { id: row.id },
      data: {
        lastCheckedAt: now,
        failingSince: since,
        lastError: lapsed
          ? 'The DNS records for this address were missing for more than a week, so it was released.'
          : CHECK_MESSAGES[result.reason],
        ...(lapsed ? { state: 'failed' } : {}),
      },
    });
    const releaseAt = since.getTime() + FAILING_GRACE_MS;
    if (lapsed) await this.endSigninsAt(row.orgId, row.hostname);
    if (lapsed) {
      await this.mailAdmins(row.orgId, `${row.hostname} was released`, [
        `The DNS records for ${row.hostname} were not right for more than a week, so the address was released and no longer reaches your organization.`,
        'To use it again, add it once more under Admin > Addresses and follow the steps shown there.',
      ]);
    } else if (!wasFailing) {
      await this.mailAdmins(row.orgId, `Check the DNS records for ${row.hostname}`, [
        `${row.hostname} is not passing its DNS check. It keeps working for now.`,
        `Make sure the CNAME record still points at your organization's address, or the verification TXT record is still in place. If it is not fixed by ${new Date(releaseAt).toDateString()}, the address will be released.`,
      ]);
    } else if (mode === 'sweep' && releaseAt - now.getTime() <= 24 * 60 * 60_000) {
      await this.mailAdmins(row.orgId, `${row.hostname} will be released tomorrow`, [
        `${row.hostname} has not passed its DNS check for almost a week. Unless the records are fixed today, it will be released tomorrow.`,
      ]);
    }
    return saved;
  }

  /** Tell the org's admins. Never throws: a mail problem must not undo a check. */
  private async mailAdmins(orgId: string, subject: string, lines: string[]): Promise<void> {
    if (!this.mail) return;
    try {
      const admins = await this.prisma.user.findMany({
        where: { orgId, orgRole: 'admin', disabledAt: null, deletedAt: null },
        select: { email: true },
        take: 20,
      });
      const text = [...lines, '', 'You get this message because you are an admin of the organization.'].join('\n');
      const esc = (l: string) => l.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
      const html = lines.map((l) => `<p>${esc(l)}</p>`).join('');
      for (const a of admins) {
        const to = deliverableEmail(a.email);
        if (to) {
          await this.mail.send({ to, subject: subject.replace(/[\r\n]+/g, ' '), text, html });
        }
      }
    } catch (err) {
      this.log.warn(`Could not mail the admins about an address: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Re-check every live address of every serving org (the daily
   * sweep). Each org is handled under its own stamp.
   */
  async sweep(): Promise<{ checked: number; released: number }> {
    const out = { checked: 0, released: 0 };
    if (!hostRoutingEnabled()) return out;
    const orgs = await this.prisma.organization.findMany({
      where: { state: { in: ['active', 'trial', 'read_only', 'suspended'] } },
      select: { id: true, slug: true },
      take: 5000,
    });
    const base = tenantBaseDomain();
    if (base === null) return out;
    for (const org of orgs) {
      await runAsOrg(org.id, async () => {
        const rows = await this.prisma.orgCustomDomain.findMany({
          where: { orgId: org.id, state: { in: ['verified', 'active'] } },
          take: MAX_CUSTOM_DOMAINS + 5,
        });
        for (const row of rows) {
          const target = `${org.slug}.${base.split(':')[0]}`;
          const result = await checkLiveDomain(this.dns, row.hostname, row.verifyToken, target);
          const saved = await this.settleLive(row, result, new Date(), 'sweep');
          out.checked += 1;
          if (saved.state === 'failed') out.released += 1;
        }
      });
    }
    return out;
  }

  async remove(me: AuthUser, id: string): Promise<void> {
    this.target(me);
    const row = await this.prisma.orgCustomDomain.findFirst({
      where: { id, orgId: me.orgId },
      select: { id: true, hostname: true, state: true },
    });
    if (!row) throw new NotFoundException();
    await this.prisma.orgCustomDomain.deleteMany({ where: { id, orgId: me.orgId } });
    const ended = await this.endSigninsAt(me.orgId, row.hostname);
    this.record(me, 'domain.remove', id, 'succeeded', row.hostname, { endedAssistantConnections: ended });
  }

  /** Sessions, codes and assistant connections made at an address end with the address. */
  private async endSigninsAt(orgId: string, hostname: string): Promise<number> {
    await this.prisma.customSession.deleteMany({ where: { orgId, hostname } });
    await this.prisma.customLoginCode.deleteMany({ where: { orgId, hostname } });
    // A connection is bound to the exact address it was approved at. Its
    // tokens and codes go with it (they cascade), so a name that is later
    // added again does not bring old connections back to life.
    const grants = await this.prisma.oauthGrant.deleteMany({ where: { orgId, hostname } });
    await this.prisma.oauthPending.deleteMany({ where: { orgId, hostname } });
    return grants?.count ?? 0;
  }

  private record(
    me: AuthUser,
    what: string,
    id: string,
    outcome: 'succeeded' | 'failed',
    hostname?: string,
    extra?: Record<string, number>,
  ): void {
    void this.audit?.record({
      orgId: me.orgId,
      actorUserId: me.id,
      action: 'admin.custom_domain',
      targetType: 'custom_domain',
      targetId: id,
      outcome,
      detail: { change: what, ...(hostname ? { hostname } : {}), ...(extra ?? {}) },
    });
  }
}

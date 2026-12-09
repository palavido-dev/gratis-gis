// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  HttpException,
  HttpStatus,
} from '@nestjs/common';

import { AdminAuditService } from '../admin/admin-audit.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { normalizeCustomHostname, type CustomHostnameProblem } from '../common/custom-domain.js';
import { hostRoutingEnabled, tenantBaseDomain } from '../common/tenant-host.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  challengeName,
  challengeValue,
  checkCustomDomain,
  systemDns,
  type DnsCheckResult,
  type DnsLookup,
} from './dns-check.js';

export const DNS_LOOKUP = Symbol('DNS_LOOKUP');

/** Custom addresses one org may hold at a time. */
export const MAX_CUSTOM_DOMAINS = 5;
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
  ) {}

  /** Where the address must point: the org's own address under our domain. */
  private target(me: AuthUser): string {
    const base = tenantBaseDomain();
    if (!hostRoutingEnabled() || base === null) throw new NotFoundException();
    return `${me.orgSlug}.${base.split(':')[0]}`;
  }

  private view(me: AuthUser, row: {
    id: string; hostname: string; state: string; verifyToken: string;
    lastCheckedAt: Date | null; lastError: string | null; verifiedAt: Date | null;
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
    const result = await checkCustomDomain(this.dns, row.hostname, row.verifyToken, target);
    const now = new Date();
    if (!result.ok) {
      const lost = row.state === 'verified' || row.state === 'active';
      const saved = await this.prisma.orgCustomDomain.update({
        where: { id: row.id },
        data: {
          lastCheckedAt: now,
          lastError: CHECK_MESSAGES[result.reason],
          // A verified name whose DNS broke keeps routing: one failed lookup
          // must not take a live address down. Only a pending one changes text.
          ...(lost ? {} : { state: 'pending' }),
        },
      });
      return this.view(me, saved);
    }
    if (row.state === 'verified' || row.state === 'active') {
      const saved = await this.prisma.orgCustomDomain.update({
        where: { id: row.id },
        data: { lastCheckedAt: now, lastError: null },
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

  async remove(me: AuthUser, id: string): Promise<void> {
    this.target(me);
    const row = await this.prisma.orgCustomDomain.findFirst({
      where: { id, orgId: me.orgId },
      select: { id: true, hostname: true },
    });
    if (!row) throw new NotFoundException();
    await this.prisma.orgCustomDomain.deleteMany({ where: { id, orgId: me.orgId } });
    this.record(me, 'domain.remove', id, 'succeeded', row.hostname);
  }

  private record(me: AuthUser, what: string, id: string, outcome: 'succeeded' | 'failed', hostname?: string): void {
    void this.audit?.record({
      orgId: me.orgId,
      actorUserId: me.id,
      action: 'admin.custom_domain',
      targetType: 'custom_domain',
      targetId: id,
      outcome,
      detail: { change: what, ...(hostname ? { hostname } : {}) },
    });
  }
}

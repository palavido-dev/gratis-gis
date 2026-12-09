// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { KeycloakAdminService } from '../admin/keycloak-admin.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { runAsOrg } from '../common/tenant-context.js';
import { tenantOrigin, tenantScheme } from './operator-config.js';

/**
 * An organization's own address, `<slug>.<base>`: letting sign-in
 * come back to it, and checking that it answers.
 */
/** The `operator_request` row whose lock serializes client changes. */
const HOST_LOCK_KEY = 'lock:tenant-host';

@Injectable()
export class TenantHostService {
  constructor(
    private readonly keycloak: KeycloakAdminService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Make sure the web client in Keycloak lists the address. Safe to
   * repeat, and it repairs a missing entry.
   *
   * Keycloak has no way to add one redirect address: the whole client
   * is read, changed and written back. Two orgs set up at once would
   * each write back a list without the other's address. So the change
   * runs inside a database transaction that holds a row lock, which
   * lets one run at a time across every API replica. The client is
   * read again afterwards and the step fails if the address is not
   * there.
   */
  async register(slug: string): Promise<void> {
    const origin = tenantOrigin(slug);
    if (origin === null) {
      throw new Error('CLOUD_BASE_DOMAIN is not set, so there is no address to register');
    }
    await this.ensureAll([origin]);
  }

  /**
   * Make sure every org that is past setup has its address on the web
   * client, and add the ones that are missing, in one write. Returns
   * how many it checked and which it added. For the operator to run
   * after a change in Keycloak, a restore, or a lost update.
   */
  async reconcile(): Promise<{ checked: number; added: string[] }> {
    const orgs = await this.prisma.organization.findMany({
      where: { state: { not: 'provisioning' } },
      select: { slug: true },
      orderBy: { slug: 'asc' },
    });
    const origins = orgs.map((o) => tenantOrigin(o.slug)).filter((o): o is string => o !== null);
    // Custom addresses that passed their DNS check, read per org under
    // the org's own stamp (the table is row-level secured).
    const scheme = tenantScheme();
    for (const org of await this.prisma.organization.findMany({
      where: { state: { not: 'provisioning' } },
      select: { id: true },
      take: 5000,
    })) {
      const rows = await runAsOrg(org.id, async () =>
        await this.prisma.orgCustomDomain.findMany({
          where: { orgId: org.id, state: { in: ['verified', 'active'] } },
          select: { hostname: true },
          take: 20,
        }),
      );
      for (const r of rows) origins.push(`${scheme}://${r.hostname}`);
    }
    if (origins.length === 0) return { checked: 0, added: [] };
    const added = await this.ensureAll(origins);
    return { checked: origins.length, added };
  }

  /**
   * An organization's own address (a verified custom hostname): the
   * same locked change as for `<slug>.<base>`. Throws when Keycloak
   * does not list it afterwards, so a caller never calls sign-in set up
   * when it is not.
   */
  async registerOrigin(origin: string): Promise<void> {
    await this.ensureAll([origin]);
  }

  /** Take a custom address off the web client (removed or released). */
  async unregisterOrigin(origin: string): Promise<void> {
    await this.lockRow();
    await this.prisma.$transaction(
      async (tx) => {
        await tx.operatorRequest.updateMany({
          where: { key: HOST_LOCK_KEY },
          data: { updatedAt: new Date() },
        });
        await this.keycloak.removeWebClientHosts([origin]);
      },
      { maxWait: 60_000, timeout: 120_000 },
    );
  }

  private async lockRow(): Promise<void> {
    await this.prisma.operatorRequest.createMany({
      data: [
        { key: HOST_LOCK_KEY, action: 'lock', requestHash: '-', status: 'completed', responseCode: 200 },
      ],
      skipDuplicates: true,
    });
  }

  /** The locked read-change-write-verify, for one address or many. Returns what it added. */
  private async ensureAll(origins: string[]): Promise<string[]> {
    await this.prisma.operatorRequest.createMany({
      data: [
        {
          key: HOST_LOCK_KEY,
          action: 'lock',
          requestHash: '-',
          status: 'completed',
          responseCode: 200,
        },
      ],
      skipDuplicates: true,
    });
    return this.prisma.$transaction(
      async (tx) => {
        // Taking the row lock: the next run waits here until this commits.
        await tx.operatorRequest.updateMany({
          where: { key: HOST_LOCK_KEY },
          data: { updatedAt: new Date() },
        });
        const missing = await this.keycloak.webClientMissingHosts(origins);
        if (missing.length === 0) return [];
        await this.keycloak.ensureWebClientHosts(missing);
        const still = await this.keycloak.webClientMissingHosts(missing);
        if (still.length > 0) {
          throw new Error(`Keycloak does not list ${still.length} address(es) after the update`);
        }
        return missing;
      },
      { maxWait: 60_000, timeout: 120_000 },
    );
  }

  /**
   * Check that something answers at the address. Any reply below 500
   * counts: a new org is still being set up, so its own address may
   * well answer "not found" at this point. Skipped when
   * OPERATOR_CONFIRM_HOST is `0`, for a local stack with no DNS.
   */
  async confirm(slug: string): Promise<void> {
    if (process.env.OPERATOR_CONFIRM_HOST === '0') return;
    const origin = tenantOrigin(slug);
    if (origin === null) throw new Error('CLOUD_BASE_DOMAIN is not set');
    let res: Response;
    try {
      res = await fetch(`${origin}/health`, {
        signal: AbortSignal.timeout(8000),
        redirect: 'manual',
      });
    } catch {
      throw new Error(`The address ${origin} did not answer`);
    }
    await res.body?.cancel();
    if (res.status >= 500) {
      throw new Error(`The address ${origin} answered with an error (${res.status})`);
    }
  }
}

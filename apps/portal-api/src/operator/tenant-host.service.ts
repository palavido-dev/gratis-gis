// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { KeycloakAdminService } from '../admin/keycloak-admin.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { tenantOrigin } from './operator-config.js';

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
    await this.prisma.$transaction(
      async (tx) => {
        // Taking the row lock: the next run waits here until this commits.
        await tx.operatorRequest.updateMany({
          where: { key: HOST_LOCK_KEY },
          data: { updatedAt: new Date() },
        });
        await this.keycloak.ensureWebClientHost(origin);
        if (!(await this.keycloak.webClientHasHost(origin))) {
          throw new Error(`Keycloak does not list ${origin} after the update`);
        }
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

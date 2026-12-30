// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

export interface SamlPin {
  entityId: string;
  preset: 'entra' | 'other';
}

/** The provider's entity ID the portal expects for each SAML sign-in method, held apart from Keycloak. */
@Injectable()
export class SamlPinStore {
  constructor(private readonly prisma: PrismaService) {}

  async set(orgId: string, alias: string, entityId: string, preset: SamlPin['preset'] = 'other'): Promise<void> {
    await this.prisma.providerSamlPin.deleteMany({ where: { orgId, alias } });
    await this.prisma.providerSamlPin.create({ data: { orgId, alias, entityId, preset } });
  }

  async get(orgId: string, alias: string): Promise<SamlPin | null> {
    const row = await this.prisma.providerSamlPin.findFirst({
      where: { orgId, alias },
      select: { entityId: true, preset: true },
    });
    return row ? { entityId: row.entityId, preset: row.preset === 'entra' ? 'entra' : 'other' } : null;
  }

  /** Every pin of an organization, by method name. */
  async list(orgId: string): Promise<Record<string, SamlPin>> {
    const rows = await this.prisma.providerSamlPin.findMany({
      where: { orgId },
      select: { alias: true, entityId: true, preset: true },
    });
    return Object.fromEntries(
      rows.map((r) => [r.alias, { entityId: r.entityId, preset: r.preset === 'entra' ? 'entra' : 'other' } as SamlPin]),
    );
  }

  /** The method was removed. */
  async forget(orgId: string, alias: string): Promise<void> {
    await this.prisma.providerSamlPin.deleteMany({ where: { orgId, alias } });
  }
}

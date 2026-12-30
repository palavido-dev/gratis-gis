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
      where: { orgId, alias, removedAt: null },
      select: { entityId: true, preset: true },
    });
    return row ? { entityId: row.entityId, preset: row.preset === 'entra' ? 'entra' : 'other' } : null;
  }

  /** Every pin of an organization, by method name. */
  async list(orgId: string): Promise<Record<string, SamlPin>> {
    const rows = await this.prisma.providerSamlPin.findMany({
      where: { orgId, removedAt: null },
      select: { alias: true, entityId: true, preset: true },
    });
    return Object.fromEntries(
      rows.map((r) => [r.alias, { entityId: r.entityId, preset: r.preset === 'entra' ? 'entra' : 'other' } as SamlPin]),
    );
  }

  /** The method was removed. The row stays, marked, so the name is never given out again. */
  async forget(orgId: string, alias: string, wasSaml = false): Promise<void> {
    const r = await this.prisma.providerSamlPin.updateMany({ where: { orgId, alias, removedAt: null }, data: { removedAt: new Date() } });
    if (r.count > 0 || !wasSaml) return;
    // A SAML method that was never pinned (made in Keycloak by hand, or its pin was lost) still keeps its name.
    const any = await this.prisma.providerSamlPin.findFirst({ where: { orgId, alias }, select: { alias: true } });
    if (any === null) await this.prisma.providerSamlPin.create({ data: { orgId, alias, entityId: '', preset: 'other', removedAt: new Date() } });
  }

  /** Every short name this organization has used for a SAML method, removed ones included. */
  async usedNames(orgId: string): Promise<string[]> {
    const rows = await this.prisma.providerSamlPin.findMany({ where: { orgId }, select: { alias: true } });
    return rows.map((r) => r.alias);
  }
}

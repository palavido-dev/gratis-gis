// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';

/** The provider's entity ID the portal expects for each SAML sign-in method, held apart from Keycloak. */
@Injectable()
export class SamlPinStore {
  constructor(private readonly prisma: PrismaService) {}

  async set(orgId: string, alias: string, entityId: string): Promise<void> {
    await this.prisma.providerSamlPin.deleteMany({ where: { orgId, alias } });
    await this.prisma.providerSamlPin.create({ data: { orgId, alias, entityId } });
  }

  async get(orgId: string, alias: string): Promise<string | null> {
    const row = await this.prisma.providerSamlPin.findFirst({ where: { orgId, alias }, select: { entityId: true } });
    return row?.entityId ?? null;
  }

  /** The method was removed. */
  async forget(orgId: string, alias: string): Promise<void> {
    await this.prisma.providerSamlPin.deleteMany({ where: { orgId, alias } });
  }
}

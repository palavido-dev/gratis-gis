// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { esriSigningSecret } from '../auth/esri-signing-secret.js';
import { ItemsService } from '../items/items.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  MAX_IDENTITY_LENGTH,
  MAX_LOOKUP_CANDIDATES,
  fingerprintOf,
  normalizeIdentity,
  orgFingerprintKey,
} from './source-fingerprint.js';

/** A portal layer that was published from the source asked about. Nothing here names the source. */
export interface SourceMatch {
  id: string;
  title: string;
  access: string;
  ownerUsername: string | null;
  ownerName: string | null;
  /** True when the caller owns it. */
  mine: boolean;
  updatedAt: string;
  /** How many layers the item holds. The add-in reuses an item only when this is one. */
  layerCount: number;
}

/**
 * Remembers which source (an SDE or file geodatabase feature class) a data layer was published
 * from, and finds layers published from a source. The source is stored only as an HMAC under a
 * key made from the server secret and the organization, in a table no route reads back. A lookup
 * answers with items the caller may already see, so it tells nobody what they could not find
 * in the catalog.
 */
@Injectable()
export class SourceFingerprintService {
  private readonly secret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly items: ItemsService,
    cfg: ConfigService,
  ) {
    this.secret = esriSigningSecret({
      GRATIS_SIGNING_SECRET: cfg.get<string>('GRATIS_SIGNING_SECRET'),
      MINIO_SECRET_KEY: cfg.get<string>('MINIO_SECRET_KEY'),
    }).secret;
  }

  private fingerprint(orgId: string, identity: string): string {
    if (typeof identity !== 'string' || normalizeIdentity(identity) === '' || identity.length > MAX_IDENTITY_LENGTH) {
      throw new BadRequestException(`identity must be text of 1 to ${MAX_IDENTITY_LENGTH} characters.`);
    }
    return fingerprintOf(orgFingerprintKey(this.secret, orgId), identity);
  }

  /** Record the source of a data layer the caller may edit. Replaces an earlier one. */
  async set(user: AuthUser, itemId: string, identity: string): Promise<void> {
    const fingerprint = this.fingerprint(user.orgId, identity);
    await this.items.assertCanEdit(user, itemId);
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') throw new BadRequestException('Only a data layer has a source.');
    await this.prisma.itemSourceFingerprint.upsert({
      where: { itemId },
      create: { itemId, orgId: user.orgId, fingerprint, setBy: user.id },
      update: { fingerprint, setBy: user.id },
    });
  }

  /** Layers in the caller's organization published from this source, that the caller can see. Newest first. */
  async lookup(user: AuthUser, identity: string): Promise<SourceMatch[]> {
    const fingerprint = this.fingerprint(user.orgId, identity);
    const rows = await this.prisma.itemSourceFingerprint.findMany({
      where: { orgId: user.orgId, fingerprint },
      select: { itemId: true },
      take: MAX_LOOKUP_CANDIDATES,
    });
    const out: SourceMatch[] = [];
    for (const { itemId } of rows) {
      // The one visibility rule every item read uses; a hidden or trashed item throws and is left out.
      const item = await this.items.get(user, itemId).catch(() => null);
      if (!item || item.type !== 'data_layer') continue;
      const layers = (item.data as { layers?: unknown } | null)?.layers;
      out.push({
        id: item.id,
        title: item.title,
        access: item.access,
        ownerUsername: item.owner?.username ?? null,
        ownerName: item.owner?.fullName ?? null,
        mine: item.ownerId === user.id,
        updatedAt: item.updatedAt.toISOString(),
        layerCount: Array.isArray(layers) ? layers.length : 0,
      });
    }
    return out.sort((a, b) => Number(b.mine) - Number(a.mine) || b.updatedAt.localeCompare(a.updatedAt));
  }
}

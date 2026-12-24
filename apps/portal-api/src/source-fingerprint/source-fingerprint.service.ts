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
  MAX_LOOKUP_ROWS_PER_SOURCE,
  MAX_VISIBILITY_CHECKS,
  MAX_LOOKUP_SOURCES,
  fingerprintOf,
  keyIdOf,
  normalizeIdentity,
  orgFingerprintKey,
} from './source-fingerprint.js';

interface ItemRow {
  id: string;
  title: string;
  access: string;
  data: unknown;
  owner: { username: string | null; fullName: string | null } | null;
}

/** A portal layer that was published from the source asked about. Nothing here names the source. */
export interface SourceMatch {
  id: string;
  title: string;
  access: string;
  ownerUsername: string | null;
  ownerName: string | null;
  /** True when the caller owns it. */
  mine: boolean;
  /** When the data was copied from its source, not when the layer was last edited. */
  copiedAt: string;
  /** How many layers the item holds. The add-in reuses an item only when this is one. */
  layerCount: number;
}

/**
 * Remembers which source (an SDE or file geodatabase feature class) a data layer was published
 * from, and finds layers published from a source. The source is stored only as an HMAC under a
 * key made from the server secret and the organization, in a table no route reads back. A lookup
 * answers with items the caller may already see, so it tells nobody what they could not find
 * in the catalog.
 *
 * The fingerprint depends on the server secret (GRATIS_SIGNING_SECRET, or MINIO_SECRET_KEY on an install
 * that has not got one yet). If that secret changes, every earlier fingerprint stops matching. That fails
 * safe: a layer is published again as a duplicate, never matched to the wrong one. Each row keeps the id
 * of the key it was made under, so old records can be told apart.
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

  private fingerprint(orgId: string, identity: string): { fingerprint: string; keyId: string } {
    if (typeof identity !== 'string' || normalizeIdentity(identity) === '' || identity.length > MAX_IDENTITY_LENGTH) {
      throw new BadRequestException(`identity must be text of 1 to ${MAX_IDENTITY_LENGTH} characters.`);
    }
    const key = orgFingerprintKey(this.secret, orgId);
    return { fingerprint: fingerprintOf(key, identity), keyId: keyIdOf(key) };
  }

  /** Record the source of a data layer the caller may edit. Replaces an earlier one. */
  async set(user: AuthUser, itemId: string, identity: string): Promise<void> {
    const { fingerprint, keyId } = this.fingerprint(user.orgId, identity);
    await this.items.assertCanEdit(user, itemId);
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer') throw new BadRequestException('Only a data layer has a source.');
    await this.prisma.itemSourceFingerprint.upsert({
      where: { itemId },
      create: { itemId, orgId: user.orgId, fingerprint, keyId, setBy: user.id },
      update: { fingerprint, keyId, setBy: user.id, copiedAt: new Date() },
    });
  }

  /**
   * For each source, the layers in the caller's organization published from it that the caller can see.
   * One answer per source, in the order asked. Own layers first, then the newest copy.
   */
  async lookup(user: AuthUser, identities: string[]): Promise<SourceMatch[][]> {
    if (!Array.isArray(identities) || identities.length === 0 || identities.length > MAX_LOOKUP_SOURCES) {
      throw new BadRequestException(`Ask about 1 to ${MAX_LOOKUP_SOURCES} sources at a time.`);
    }
    const prints = identities.map((identity) => this.fingerprint(user.orgId, identity).fingerprint);
    const distinct = [...new Set(prints)];
    const forMatch = (item: ItemRow, copiedAt: Date, mine: boolean): SourceMatch => {
      const layers = (item.data as { layers?: unknown } | null)?.layers;
      return {
        id: item.id,
        title: item.title,
        access: item.access,
        ownerUsername: item.owner?.username ?? null,
        ownerName: item.owner?.fullName ?? null,
        mine,
        copiedAt: copiedAt.toISOString(),
        layerCount: Array.isArray(layers) ? layers.length : 0,
      };
    };
    const live = { type: 'data_layer', deletedAt: null } as const;
    const itemSelect = {
      id: true,
      title: true,
      access: true,
      data: true,
      owner: { select: { username: true, fullName: true } },
    } as const;

    // 1. The caller's own copies. The owner can always see them, so no visibility call is needed, and
    //    nobody else's layers can push one out of the answer. A few rows per source, from an indexed
    //    query for each, so reading each layer's data (to count its layers) stays small.
    const own = new Map<string, { copiedAt: Date; item: ItemRow }[]>();
    for (const print of distinct) {
      const rows = await this.prisma.itemSourceFingerprint.findMany({
        where: { orgId: user.orgId, fingerprint: print, item: { ownerId: user.id, ...live } },
        select: { copiedAt: true, item: { select: itemSelect } },
        orderBy: { copiedAt: 'desc' },
        take: MAX_LOOKUP_CANDIDATES,
      });
      own.set(print, rows as { copiedAt: Date; item: ItemRow }[]);
    }

    // 2. Other people's copies, newest first, a few rows per source from an indexed query for each source.
    const others = new Map<string, { itemId: string; copiedAt: Date }[]>();
    for (const print of distinct) {
      const rows = await this.prisma.itemSourceFingerprint.findMany({
        where: { orgId: user.orgId, fingerprint: print, item: { ownerId: { not: user.id }, ...live } },
        select: { itemId: true, copiedAt: true },
        orderBy: { copiedAt: 'desc' },
        take: MAX_LOOKUP_ROWS_PER_SOURCE,
      });
      others.set(print, rows);
    }

    // Walk the candidates one level at a time across all sources, so a spent budget never starves the
    // later sources, and stop a source once it has enough that the caller can see.
    const found = new Map<string, SourceMatch[]>();
    for (const print of distinct) {
      found.set(
        print,
        own.get(print)!.map((r) => forMatch(r.item, r.copiedAt, true)),
      );
    }
    const seen = new Map<string, Awaited<ReturnType<ItemsService['get']>> | null>();
    let checks = 0;
    for (let depth = 0; depth < MAX_LOOKUP_ROWS_PER_SOURCE && checks < MAX_VISIBILITY_CHECKS; depth++) {
      for (const print of distinct) {
        const list = found.get(print)!;
        if (list.length >= MAX_LOOKUP_CANDIDATES) continue;
        const row = others.get(print)![depth];
        if (!row) continue;
        if (!seen.has(row.itemId)) {
          if (checks++ >= MAX_VISIBILITY_CHECKS) break;
          // The one visibility rule every item read uses; a hidden or trashed item throws and is left out.
          seen.set(row.itemId, await this.items.get(user, row.itemId).catch(() => null));
        }
        const item = seen.get(row.itemId);
        if (item && item.type === 'data_layer') list.push(forMatch(item as unknown as ItemRow, row.copiedAt, false));
      }
    }
    const answers: SourceMatch[][] = prints.map((print) =>
      [...found.get(print)!].sort((x, y) => Number(y.mine) - Number(x.mine) || y.copiedAt.localeCompare(x.copiedAt)),
    );
    return answers;
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { isMultiTenant } from '../common/tenancy.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { BoundedLru } from './storage-ledger.service.js';

/** What the portal knows about one org's limits. Numbers only. */
export interface Entitlement {
  planCode: string | null;
  /** Null means unlimited. */
  storageBytesLimit: number | null;
  storageGracePct: number;
  maxConcurrentJobs: number | null;
  maxUploadBytes: number | null;
  aiMonthlyRequests: number | null;
  /** Days of edit history kept. Null keeps all of it. */
  historyRetentionDays: number | null;
  features: Record<string, unknown>;
  source: string;
  updatedAt: Date | null;
}

export const UNLIMITED: Readonly<Entitlement> = Object.freeze({
  planCode: null,
  storageBytesLimit: null,
  storageGracePct: 5,
  maxConcurrentJobs: null,
  maxUploadBytes: null,
  aiMonthlyRequests: null,
  historyRetentionDays: null,
  features: {},
  source: 'none',
  updatedAt: null,
});

/** How long a read entitlement is kept. The operator interface clears it on a write. */
export const ENTITLEMENT_CACHE_MS = 60_000;
const CACHE_MAX = 5_000;

export interface EntitlementInput {
  planCode?: string | null;
  storageBytesLimit?: number | null;
  storageGracePct?: number;
  maxConcurrentJobs?: number | null;
  maxUploadBytes?: number | null;
  aiMonthlyRequests?: number | null;
  historyRetentionDays?: number | null;
  features?: Record<string, unknown>;
  source?: string;
}

/**
 * Limits per org. In `single` mode there is no limit and no query is
 * made. In `multi` mode an org with no row has no limit either: a
 * limit exists only once the operator interface has set one.
 *
 * A read is kept for 60 seconds in this process. A write through the
 * operator interface clears this process's copy at once; other
 * processes see it within the 60 seconds.
 */
@Injectable()
export class EntitlementService {
  private readonly cache = new BoundedLru<{ at: number; value: Entitlement }>(CACHE_MAX);

  constructor(private readonly prisma: PrismaService) {}

  async get(orgId: string, now: number = Date.now()): Promise<Entitlement> {
    if (!isMultiTenant()) return UNLIMITED;
    const hit = this.cache.get(orgId);
    if (hit && now - hit.at < ENTITLEMENT_CACHE_MS) return hit.value;
    const row = await this.prisma.orgEntitlement.findFirst({ where: { orgId } });
    const value: Entitlement = row ? this.fromRow(row) : UNLIMITED;
    this.cache.set(orgId, { at: now, value });
    return value;
  }

  /** The row as stored, or null. Never cached; for the operator interface. */
  async find(orgId: string): Promise<Entitlement | null> {
    const row = await this.prisma.orgEntitlement.findFirst({ where: { orgId } });
    if (!row) return null;
    return this.fromRow(row);
  }

  /** Create or change an org's entitlement. Only the fields given change. */
  async put(orgId: string, input: EntitlementInput): Promise<Entitlement> {
    const data = {
      ...(input.planCode !== undefined ? { planCode: input.planCode } : {}),
      ...(input.storageBytesLimit !== undefined
        ? {
            storageBytesLimit:
              input.storageBytesLimit === null ? null : BigInt(Math.trunc(input.storageBytesLimit)),
          }
        : {}),
      ...(input.storageGracePct !== undefined ? { storageGracePct: input.storageGracePct } : {}),
      ...(input.maxConcurrentJobs !== undefined
        ? { maxConcurrentJobs: input.maxConcurrentJobs }
        : {}),
      ...(input.maxUploadBytes !== undefined
        ? {
            maxUploadBytes:
              input.maxUploadBytes === null ? null : BigInt(Math.trunc(input.maxUploadBytes)),
          }
        : {}),
      ...(input.aiMonthlyRequests !== undefined
        ? { aiMonthlyRequests: input.aiMonthlyRequests }
        : {}),
      ...(input.historyRetentionDays !== undefined
        ? { historyRetentionDays: input.historyRetentionDays }
        : {}),
      ...(input.features !== undefined ? { features: input.features as object } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      updatedAt: new Date(),
    };
    const row = await this.prisma.orgEntitlement.upsert({
      where: { orgId },
      create: { orgId, ...data },
      update: data,
    });
    this.cache.delete(orgId);
    return this.fromRow(row);
  }

  private fromRow(row: {
    planCode: string | null;
    storageBytesLimit: bigint | null;
    storageGracePct: number;
    maxConcurrentJobs: number | null;
    maxUploadBytes: bigint | null;
    aiMonthlyRequests: number | null;
    historyRetentionDays: number | null;
    features: unknown;
    source: string;
    updatedAt: Date;
  }): Entitlement {
    return {
      planCode: row.planCode,
      storageBytesLimit: row.storageBytesLimit === null ? null : Number(row.storageBytesLimit),
      storageGracePct: row.storageGracePct,
      maxConcurrentJobs: row.maxConcurrentJobs,
      maxUploadBytes: row.maxUploadBytes === null ? null : Number(row.maxUploadBytes),
      aiMonthlyRequests: row.aiMonthlyRequests,
      historyRetentionDays: row.historyRetentionDays,
      features: (row.features ?? {}) as Record<string, unknown>,
      source: row.source,
      updatedAt: row.updatedAt,
    };
  }
}

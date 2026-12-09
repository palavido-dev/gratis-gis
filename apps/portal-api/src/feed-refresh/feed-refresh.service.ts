// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { HttpException, HttpStatus } from '@nestjs/common';
import type { FeedRefresh, Prisma } from '@prisma/client';

import { parseIntEnv } from '../common/env.js';
import { isMultiTenant } from '../common/tenancy.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { checkFeedUrl } from './feed-fetch.js';
import { encryptFeedSecret } from './feed-secret.js';
import {
  FEED_AUTH_PLACEMENTS,
  FEED_FORMATS,
  FEED_MAX_INTERVAL_MINUTES,
  FEED_MIN_INTERVAL_MINUTES,
  FEED_MODES,
  FEED_NOTIFY_AFTER_FAILURES,
  type FeedAuthPlacement,
  type FeedFormat,
  type FeedMode,
  type FeedOptions,
} from './feed-types.js';

/** A feed run that has not finished within this long has lost its worker. */
export const FEED_STALE_AFTER_MS = 15 * 60 * 1000;

/** Longest wait between tries after repeated failures. */
const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

/** What the API returns about a feed. The secret is never part of it. */
export interface FeedView {
  url: string;
  format: FeedFormat;
  authPlacement: FeedAuthPlacement | null;
  authName: string | null;
  hasSecret: boolean;
  intervalMinutes: number;
  mode: FeedMode;
  keyField: string | null;
  removeMissing: boolean;
  maxDropPercent: number;
  fieldMap: Record<string, string> | null;
  options: FeedOptions | null;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: 'ok' | 'skipped' | 'failed' | null;
  lastAdded: number;
  lastUpdated: number;
  lastRemoved: number;
  lastUnchanged: number;
  lastError: string | null;
  lastNote: string | null;
  failureCount: number;
  nextRunAt: string;
  running: boolean;
}

export interface FeedInput {
  url: string;
  format: FeedFormat;
  authPlacement?: FeedAuthPlacement | null;
  authName?: string | null;
  /** Set a new secret. Absent keeps the stored one; null or '' clears it. */
  secret?: string | null | undefined;
  intervalMinutes: number;
  mode: FeedMode;
  keyField?: string | null;
  removeMissing?: boolean;
  maxDropPercent?: number;
  fieldMap?: Record<string, string> | null;
  options?: FeedOptions | null;
  enabled?: boolean;
}

export interface RunResult {
  status: 'ok' | 'skipped' | 'failed';
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  error: string | null;
  note: string | null;
  /** Switch the feed off: the person who set it up may no longer change it. */
  pause?: boolean;
}

/** Feeds one organization may have, in many-org mode. */
export function maxFeedsPerOrg(): number | null {
  if (!isMultiTenant()) return null;
  return parseIntEnv('FEED_REFRESH_MAX_PER_ORG', 25, { min: 1 });
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const QUERY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** Header names a feed must not set: they would change how the request is read. */
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie']);

export function toView(row: FeedRefresh, now: Date = new Date()): FeedView {
  return {
    url: row.url,
    format: row.format as FeedFormat,
    authPlacement: (row.authPlacement as FeedAuthPlacement | null) ?? null,
    authName: row.authName,
    hasSecret: row.encryptedSecret !== null,
    intervalMinutes: row.intervalMinutes,
    mode: row.mode as FeedMode,
    keyField: row.keyField,
    removeMissing: row.removeMissing,
    maxDropPercent: row.maxDropPercent,
    fieldMap: (row.fieldMap as Record<string, string> | null) ?? null,
    options: (row.options as FeedOptions | null) ?? null,
    enabled: row.enabled,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastStatus: (row.lastStatus as FeedView['lastStatus']) ?? null,
    lastAdded: row.lastAdded,
    lastUpdated: row.lastUpdated,
    lastRemoved: row.lastRemoved,
    lastUnchanged: row.lastUnchanged,
    lastError: row.lastError,
    lastNote: row.lastNote,
    failureCount: row.failureCount,
    nextRunAt: row.nextRunAt.toISOString(),
    running: row.runningSince !== null && now.getTime() - row.runningSince.getTime() < FEED_STALE_AFTER_MS,
  };
}

/**
 * Wait before the next try. The first two failures retry at the normal
 * rhythm; from the third the wait doubles each time, up to a day (or
 * the interval itself when that is longer).
 */
export function nextRunDelayMs(intervalMinutes: number, failureCount: number): number {
  const base = intervalMinutes * 60_000;
  if (failureCount < FEED_NOTIFY_AFTER_FAILURES) return base;
  return Math.min(Math.max(base, MAX_BACKOFF_MS), base * 2 ** Math.min(failureCount - FEED_NOTIFY_AFTER_FAILURES + 1, 10));
}

@Injectable()
export class FeedRefreshService {
  constructor(private readonly prisma: PrismaService) {}

  async get(itemId: string, layerId: string): Promise<FeedRefresh | null> {
    return this.prisma.feedRefresh.findFirst({ where: { itemId, layerId } });
  }

  async view(itemId: string, layerId: string): Promise<FeedView | null> {
    const row = await this.get(itemId, layerId);
    return row ? toView(row) : null;
  }

  /** Check an author's input against the layer's fields. Throws 400 with a plain message. */
  validate(input: FeedInput, layerFields: readonly string[]): void {
    if (!FEED_FORMATS.includes(input.format)) throw new BadRequestException('Unknown feed format.');
    if (!FEED_MODES.includes(input.mode)) throw new BadRequestException('Unknown refresh mode.');
    try {
      checkFeedUrl(input.url);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Bad address.');
    }
    if (
      !Number.isInteger(input.intervalMinutes) ||
      input.intervalMinutes < FEED_MIN_INTERVAL_MINUTES ||
      input.intervalMinutes > FEED_MAX_INTERVAL_MINUTES
    ) {
      throw new BadRequestException(
        `The refresh interval must be between ${FEED_MIN_INTERVAL_MINUTES} minutes and 30 days.`,
      );
    }
    const drop = input.maxDropPercent ?? 50;
    if (!Number.isInteger(drop) || drop < 0 || drop > 100) {
      throw new BadRequestException('The removal limit must be a whole number from 0 to 100.');
    }
    if (input.mode === 'upsert') {
      if (!input.keyField) throw new BadRequestException('Pick the field that identifies a feature.');
      if (!layerFields.includes(input.keyField)) {
        throw new BadRequestException(`The layer has no field "${input.keyField}".`);
      }
    }
    const placement = input.authPlacement ?? null;
    if (placement !== null) {
      if (!FEED_AUTH_PLACEMENTS.includes(placement)) throw new BadRequestException('Unknown key placement.');
      const name = input.authName ?? '';
      const ok = placement === 'header' ? HEADER_NAME.test(name) : QUERY_NAME.test(name);
      if (!ok || (placement === 'header' && FORBIDDEN_HEADERS.has(name.toLowerCase()))) {
        throw new BadRequestException('The name the access key is sent under is not valid.');
      }
    }
    if (input.fieldMap) {
      const targets = new Set<string>();
      for (const [source, target] of Object.entries(input.fieldMap)) {
        if (typeof target !== 'string' || !layerFields.includes(target)) {
          throw new BadRequestException(`The layer has no field "${String(target)}" to put "${source}" in.`);
        }
        if (targets.has(target)) {
          throw new BadRequestException(`Two columns are mapped to "${target}".`);
        }
        targets.add(target);
      }
    }
  }

  async upsert(
    orgId: string,
    actorId: string,
    itemId: string,
    layerId: string,
    input: FeedInput,
  ): Promise<FeedView> {
    const existing = await this.get(itemId, layerId);
    if (!existing) {
      const limit = maxFeedsPerOrg();
      if (limit !== null && (await this.prisma.feedRefresh.count({ where: { orgId } })) >= limit) {
        throw new HttpException(
          `Your organization already has ${limit} layers refreshing from a feed. Remove one first.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
    const id = existing?.id ?? randomUUID();
    // A new secret is encrypted; an absent one keeps what is stored; an
    // empty one, or no key placement, clears it.
    let secret: { encryptedSecret: string | null; secretIv: string | null };
    const placement = input.authPlacement ?? null;
    if (placement === null || input.secret === null || input.secret === '') {
      secret = { encryptedSecret: null, secretIv: null };
    } else if (typeof input.secret === 'string') {
      const enc = encryptFeedSecret(id, input.secret);
      secret = { encryptedSecret: enc.ciphertext, secretIv: enc.iv };
    } else {
      // A stored key belongs to the origin it was saved for.
      if (existing?.encryptedSecret && !sameOrigin(existing.url, input.url.trim())) {
        throw new BadRequestException(
          'The address is on a different site. Enter the access key again, or clear it.',
        );
      }
      secret = {
        encryptedSecret: existing?.encryptedSecret ?? null,
        secretIv: existing?.secretIv ?? null,
      };
    }
    if (placement !== null && secret.encryptedSecret === null) {
      throw new BadRequestException('Enter the access key, or remove the key settings.');
    }
    const data = {
      url: input.url.trim(),
      format: input.format,
      authPlacement: placement,
      authName: placement === null ? null : (input.authName ?? null),
      ...secret,
      intervalMinutes: input.intervalMinutes,
      mode: input.mode,
      keyField: input.mode === 'upsert' ? (input.keyField ?? null) : null,
      removeMissing: input.mode === 'upsert' ? (input.removeMissing ?? false) : false,
      maxDropPercent: input.maxDropPercent ?? 50,
      fieldMap: (input.fieldMap ?? null) as Prisma.InputJsonValue | null as never,
      options: (input.options ?? null) as Prisma.InputJsonValue | null as never,
      enabled: input.enabled ?? true,
    };
    const nextRunAt = new Date();
    const row = existing
      ? await this.prisma.feedRefresh.update({
          where: { id },
          // A saved change runs soon, so the author sees whether it works.
          // Whoever saves last is who the feed runs as, so an admin saving a
          // paused feed takes it over.
          data: { ...data, createdBy: actorId, nextRunAt, failureCount: 0, ownerNotifiedAt: null },
        })
      : await this.prisma.feedRefresh.create({
          data: { id, orgId, itemId, layerId, createdBy: actorId, ...data, nextRunAt },
        });
    return toView(row);
  }

  async remove(itemId: string, layerId: string): Promise<void> {
    await this.prisma.feedRefresh.deleteMany({ where: { itemId, layerId } });
  }

  /** Ask for a run at the next poll. */
  async runSoon(itemId: string, layerId: string): Promise<FeedView> {
    const row = await this.get(itemId, layerId);
    if (!row) throw new NotFoundException('This layer has no feed.');
    const updated = await this.prisma.feedRefresh.update({
      where: { id: row.id },
      data: { nextRunAt: new Date(), enabled: true },
    });
    return toView(updated);
  }

  /**
   * Claim up to `limit` feeds that are due, at most one per
   * organization and never one whose organization already has a feed
   * running, so one organization cannot hold every worker slot. In
   * many-org mode an organization that cannot run jobs (read-only,
   * suspended, being set up or deleted) is skipped. Runs as system
   * work: it reads every organization.
   */
  async claimDue(limit: number, now: Date = new Date()): Promise<FeedRefresh[]> {
    const staleBefore = new Date(now.getTime() - FEED_STALE_AFTER_MS);
    const running = await this.prisma.feedRefresh.findMany({
      where: { runningSince: { gte: staleBefore } },
      select: { orgId: true },
    });
    const busy = new Set(running.map((r) => r.orgId));
    const candidates = await this.prisma.feedRefresh.findMany({
      where: {
        enabled: true,
        nextRunAt: { lte: now },
        OR: [{ runningSince: null }, { runningSince: { lt: staleBefore } }],
        ...(isMultiTenant() ? { org: { state: { in: ['trial', 'active'] } } } : {}),
      },
      orderBy: { nextRunAt: 'asc' },
      take: Math.max(limit * 5, 20),
    });
    const claimed: FeedRefresh[] = [];
    for (const row of candidates) {
      if (claimed.length >= limit) break;
      if (busy.has(row.orgId)) continue;
      const won = await this.prisma.feedRefresh.updateMany({
        where: {
          id: row.id,
          OR: [{ runningSince: null }, { runningSince: { lt: staleBefore } }],
        },
        data: { runningSince: now },
      });
      if (won.count !== 1) continue;
      busy.add(row.orgId);
      claimed.push({ ...row, runningSince: now });
    }
    return claimed;
  }

  /** Record how a run ended and when the next one is due. */
  async finish(row: FeedRefresh, result: RunResult, now: Date = new Date()): Promise<FeedRefresh> {
    const failed = result.status !== 'ok';
    const failureCount = failed ? row.failureCount + 1 : 0;
    return this.prisma.feedRefresh.update({
      where: { id: row.id },
      data: {
        runningSince: null,
        lastRunAt: now,
        lastStatus: result.status,
        lastAdded: result.added,
        lastUpdated: result.updated,
        lastRemoved: result.removed,
        lastUnchanged: result.unchanged,
        lastError: result.error,
        lastNote: result.note,
        failureCount,
        nextRunAt: new Date(now.getTime() + nextRunDelayMs(row.intervalMinutes, failureCount)),
        ...(failed ? {} : { ownerNotifiedAt: null }),
        ...(result.pause === true ? { enabled: false } : {}),
      },
    });
  }

  async markNotified(id: string, now: Date = new Date()): Promise<void> {
    await this.prisma.feedRefresh.update({ where: { id }, data: { ownerNotifiedAt: now } });
  }
}

/** True when both addresses have the same scheme, host and port. */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { FeedRefresh } from '@prisma/client';
import { validateFeatureProperties, describeViolations, type FeatureField } from '@gratis-gis/shared-types';

import { runAsOrg } from '../common/tenant-context.js';
import { DataLayerFeaturesService, type LayerSchema } from '../data-layer/features.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ROW_OVERHEAD_BYTES } from '../storage/feature-usage.js';
import { StorageQuotaService } from '../storage/storage-quota.service.js';
import { StorageLimitReachedException } from '../storage/storage-quota.js';
import { keyOf, planRefresh, ruleRefusalStops, type ExistingFeature } from './feed-diff.js';
import { FeedFetchError, readFeed, scrub } from './feed-fetch.js';
import { FeedParseError } from './feed-parse.js';
import { FeedRefreshService, type RunResult } from './feed-refresh.service.js';
import { decryptFeedSecret } from './feed-secret.js';
import {
  FEED_MAX_FEATURES,
  FEED_NOTIFY_AFTER_FAILURES,
  setProp,
  type FeedAuthPlacement,
  type FeedFeature,
  type FeedFormat,
  type FeedMode,
  type FeedOptions,
} from './feed-types.js';

/** Longest one refresh may run before it is given up. */
const RUN_DEADLINE_MS = 10 * 60 * 1000;

const NO_CHANGE: Omit<RunResult, 'status' | 'error' | 'note'> = { added: 0, updated: 0, removed: 0, unchanged: 0 };

export function failure(error: string): RunResult {
  return { ...NO_CHANGE, status: 'failed', error, note: null };
}

/**
 * Source columns to layer fields. An explicit map wins; with none, a
 * column is used when a layer field has the same name, ignoring case.
 */
export function effectiveFieldMap(
  stored: Record<string, string> | null,
  columns: readonly string[],
  fields: readonly FeatureField[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (stored && Object.keys(stored).length > 0) {
    for (const [source, target] of Object.entries(stored)) out.set(source, target);
    return out;
  }
  const byLower = new Map(fields.map((f) => [f.name.toLowerCase(), f.name]));
  for (const c of columns) {
    const target = byLower.get(c.toLowerCase());
    if (target) out.set(c, target);
  }
  return out;
}

export interface MappedFeed {
  rows: FeedFeature[];
  /** Rows dropped because they did not fit the layer, with the first reason. */
  invalid: number;
  firstProblem: string | null;
  /** Keys of the dropped rows, so a removal does not take their features. */
  invalidKeys: Set<string>;
}

/** Apply the field map, then the layer's own validation, row by row. */
export function mapAndValidate(
  features: readonly FeedFeature[],
  map: ReadonlyMap<string, string>,
  schema: LayerSchema,
  keyField: string | null,
): MappedFeed {
  const rows: FeedFeature[] = [];
  const invalidKeys = new Set<string>();
  let invalid = 0;
  let firstProblem: string | null = null;
  features.forEach((f, i) => {
    const mapped: Record<string, unknown> = {};
    for (const [source, target] of map) {
      if (Object.prototype.hasOwnProperty.call(f.properties, source)) setProp(mapped, target, f.properties[source]);
    }
    const result = validateFeatureProperties(schema.fields, mapped, {
      mode: 'create',
      pickLists: schema.pickLists,
    });
    if (!result.ok) {
      invalid += 1;
      firstProblem ??= `Row ${i + 1}: ${describeViolations(result.violations)}`;
      const k = keyField ? keyOf(mapped, keyField) : null;
      if (k !== null) invalidKeys.add(k);
      return;
    }
    rows.push({ properties: result.value, geometry: f.geometry });
  });
  return { rows, invalid, firstProblem, invalidKeys };
}

/** Rough bytes the new rows add, for the storage check before writing. */
export function estimateBytes(rows: readonly FeedFeature[]): number {
  let total = 0;
  for (const r of rows) total += ROW_OVERHEAD_BYTES + Buffer.byteLength(JSON.stringify(r), 'utf8');
  return total;
}

@Injectable()
export class FeedRunner {
  private readonly log = new Logger(FeedRunner.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly feeds: FeedRefreshService,
    private readonly features: DataLayerFeaturesService,
    @Optional() private readonly quota?: StorageQuotaService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  /** Run one claimed feed as its organization and record the outcome. */
  async runClaimed(row: FeedRefresh): Promise<void> {
    let result: RunResult;
    try {
      result = await runAsOrg(row.orgId, () => this.withDeadline(this.execute(row)), { userId: row.createdBy });
    } catch (err) {
      this.log.error(
        `Feed ${row.id} crashed: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
      result = failure('The refresh stopped unexpectedly. It will try again.');
    }
    const updated = await runAsOrg(row.orgId, () => this.feeds.finish(row, result), { userId: row.createdBy });
    if (result.pause === true) {
      await runAsOrg(row.orgId, () => this.tellOwnerAndAdmins(updated, result.error ?? ''), {
        userId: row.createdBy,
      }).catch((err) => this.log.warn(`Could not tell the owners of feed ${row.id}: ${String(err)}`));
      return;
    }
    if (updated.failureCount >= FEED_NOTIFY_AFTER_FAILURES && updated.ownerNotifiedAt === null) {
      await runAsOrg(row.orgId, () => this.tellOwner(updated, result.error ?? result.note ?? ''), {
        userId: row.createdBy,
      }).catch((err) => this.log.warn(`Could not tell the owner of feed ${row.id}: ${String(err)}`));
    }
  }

  private async withDeadline<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The refresh took too long.')), RUN_DEADLINE_MS);
    });
    try {
      return await Promise.race([work, limit]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** A paused feed goes to the item's owner and every active org admin. */
  private async tellOwnerAndAdmins(row: FeedRefresh, error: string): Promise<void> {
    if (!this.notifications) return;
    const item = await this.prisma.item.findFirst({
      where: { id: row.itemId },
      select: { title: true, ownerId: true },
    });
    const admins = await this.prisma.user.findMany({
      where: { orgId: row.orgId, orgRole: 'admin', deletedAt: null, disabledAt: null },
      select: { id: true },
    });
    const owner = item
      ? await this.prisma.user.findFirst({
          where: { id: item.ownerId, orgId: row.orgId, deletedAt: null, disabledAt: null },
          select: { id: true },
        })
      : null;
    const ids = new Set([...admins.map((a) => a.id), ...(owner ? [owner.id] : [])]);
    for (const id of ids) {
      await this.notifications.notify(id, 'feed_refresh_failing', {
        itemId: row.itemId,
        itemTitle: item?.title ?? '',
        failures: row.failureCount,
        error: error.slice(0, 500),
      });
    }
    await this.feeds.markNotified(row.id);
  }

  private async tellOwner(row: FeedRefresh, error: string): Promise<void> {
    if (!this.notifications) return;
    const item = await this.prisma.item.findFirst({ where: { id: row.itemId }, select: { title: true } });
    await this.notifications.notify(row.createdBy, 'feed_refresh_failing', {
      itemId: row.itemId,
      itemTitle: item?.title ?? '',
      failures: row.failureCount,
      error: scrub(error, decryptFeedSecret(row.id, row)).slice(0, 500),
    });
    await this.feeds.markNotified(row.id);
  }

  /** One refresh. Returns the outcome; throws only on a bug. */
  async execute(row: FeedRefresh): Promise<RunResult> {
    const secretValue = decryptFeedSecret(row.id, row);
    if (row.encryptedSecret !== null && secretValue === null) {
      return failure('The stored access key cannot be read. Enter it again.');
    }
    const item = await this.prisma.item.findFirst({
      where: { id: row.itemId },
      select: { id: true, ownerId: true, deletedAt: true },
    });
    if (!item || item.deletedAt !== null) return failure('The layer no longer exists.');
    // The feed writes as the person who set it up, so that person must
    // still be allowed to: active in this organization, and the item's
    // owner or an organization admin (the same rule as setting a feed up).
    const author = await this.prisma.user.findFirst({
      where: { id: row.createdBy, orgId: row.orgId, deletedAt: null, disabledAt: null },
      select: { id: true, username: true, orgRole: true },
    });
    if (!author || (author.id !== item.ownerId && author.orgRole !== 'admin')) {
      return {
        ...failure(
          'The person who set this feed up can no longer change this layer, so the feed was paused. Open the layer and save the feed again to turn it back on.',
        ),
        pause: true,
      };
    }

    let schema: LayerSchema;
    try {
      schema = await this.features.loadLayerSchema(row.itemId, row.layerId);
    } catch {
      return failure('The layer no longer exists.');
    }

    const source = {
      url: row.url,
      format: row.format as FeedFormat,
      options: (row.options as FeedOptions | null) ?? {},
      secret:
        row.authPlacement && row.authName && secretValue !== null
          ? { placement: row.authPlacement as FeedAuthPlacement, name: row.authName, value: secretValue }
          : null,
    };
    let parsed;
    try {
      parsed = await readFeed(source);
    } catch (err) {
      if (err instanceof FeedFetchError || err instanceof FeedParseError) return failure(err.message);
      throw err;
    }

    const map = effectiveFieldMap((row.fieldMap as Record<string, string> | null) ?? null, parsed.columns, schema.fields);
    if (map.size === 0 && parsed.features.some((f) => Object.keys(f.properties).length > 0)) {
      return failure('None of the feed columns match a field of the layer. Map the columns and save again.');
    }
    const mapped = mapAndValidate(parsed.features, map, schema, row.mode === 'upsert' ? row.keyField : null);
    if (parsed.features.length > 0 && mapped.rows.length === 0) {
      return failure(`No row of the feed fits the layer. ${mapped.firstProblem ?? ''}`.trim());
    }

    const current = await this.features.readAllFeatures(row.itemId, row.layerId, FEED_MAX_FEATURES);
    if (current === null) {
      return failure(
        `The layer holds more than ${FEED_MAX_FEATURES.toLocaleString('en-US')} features, more than a feed refresh handles.`,
      );
    }
    const existing: ExistingFeature[] = current.map((f) => ({
      id: f.id,
      properties: f.properties,
      geometry: f.geometry,
    }));
    const plan = planRefresh(existing, mapped.rows, {
      mode: row.mode as FeedMode,
      keyField: row.keyField,
      removeMissing: row.removeMissing,
      maxDropPercent: row.maxDropPercent,
      protectedKeys: mapped.invalidKeys,
    });
    const notes: string[] = [];
    if (mapped.invalid > 0) notes.push(`${mapped.invalid} rows left out. ${mapped.firstProblem ?? ''}`.trim());
    if (plan.skippedNoKey > 0) notes.push(`${plan.skippedNoKey} rows had no value in the key field.`);
    if (plan.skippedDuplicate > 0) notes.push(`${plan.skippedDuplicate} rows repeated a key.`);
    const note = notes.length > 0 ? notes.join(' ').slice(0, 1000) : null;

    if (plan.refused) {
      return { ...NO_CHANGE, status: 'skipped', error: plan.refused, note };
    }

    // The layer's rules. A row a block constraint refuses is left out. That
    // must not turn into a wipe: in replace mode a refused row would be
    // deleted and not re-created, and a refusal on most rows (a rule whose
    // source table is gone refuses all of them) is no refresh at all.
    const ruled = await this.features.applyFeedRules(row.itemId, row.layerId, {
      creates: plan.creates,
      updates: plan.updates,
    });
    if (ruled.refused > 0) {
      const why = ruled.refusals
        .slice(0, 3)
        .map((r) => `${r.count} x ${r.message}`)
        .join('; ');
      const detail = `${ruled.refused} rows are refused by a rule on the layer (${why}).`;
      if (
        ruleRefusalStops({
          mode: row.mode as FeedMode,
          refused: ruled.refused,
          deletes: plan.deletes.length,
          existing: existing.length,
          maxDropPercent: row.maxDropPercent,
        })
      ) {
        return {
          ...NO_CHANGE,
          status: 'skipped',
          error: `${detail} Nothing was changed.`.slice(0, 1000),
          note,
        };
      }
      notes.push(detail);
    }
    const finalNote = notes.length > 0 ? notes.join(' ').slice(0, 1000) : null;

    if (plan.creates.length > 0) {
      try {
        await this.quota?.assertRoom(row.orgId, estimateBytes(ruled.creates));
      } catch (err) {
        if (err instanceof StorageLimitReachedException) {
          return failure('Your organization is out of storage, so the refresh was not applied.');
        }
        throw err;
      }
    }

    const byId = new Map(existing.map((e) => [e.id, e]));
    const written = await this.features.applyFeedChanges(
      row.itemId,
      row.layerId,
      {
        creates: ruled.creates,
        updates: ruled.updates.map((u) => ({ ...u, before: byId.get(u.id)?.geometry ?? null })),
        deletes: plan.deletes.map((id) => ({ id, geometry: byId.get(id)?.geometry ?? null })),
      },
      { id: author.id, username: author.username },
    );
    return {
      status: 'ok',
      added: written.created,
      updated: written.updated,
      removed: written.deleted,
      unchanged: plan.unchanged,
      error: null,
      note: finalNote,
    };
  }
}

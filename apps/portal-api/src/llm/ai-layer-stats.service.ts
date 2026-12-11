// SPDX-License-Identifier: AGPL-3.0-or-later
import { tableHiddenByAreaLimit } from '../data-layer/layer-access.js';
import { Injectable } from '@nestjs/common';
import type { Item, ItemShare } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from '../data-layer/features.service.js';
import { ItemsService } from '../items/items.service.js';
import { SharingService, featureScopeFilter } from '../items/sharing.service.js';
import type { HistogramBin } from '../util/class-breaks.js';

export interface FieldHistogram {
  min: number;
  max: number;
  bins: HistogramBin[];
}

/** Bars in the histogram the break methods work from. */
const HISTOGRAM_BINS = 200;

/**
 * Measures a field of a layer the caller can read, so the breaks and
 * the colored values come from the data and never from the model. A
 * read is scoped the way every other read is: the caller's share geo
 * limit and own-rows rule apply, so the numbers describe the rows this
 * person can see. Any failure answers null and the build falls back to
 * a simple style and says so.
 */
@Injectable()
export class AiLayerStatsService {
  constructor(
    private readonly items: ItemsService,
    private readonly sharing: SharingService,
    private readonly features: DataLayerFeaturesService,
  ) {}

  async histogram(
    user: AuthUser,
    itemId: string,
    layerKey: string,
    field: string,
  ): Promise<FieldHistogram | null> {
    try {
      const scope = await this.scopeFor(user, itemId, layerKey);
      if (!scope) return null;
      const range = await this.features.aggregateFeatures(itemId, layerKey, {
        aggs: [
          { op: 'min', field, as: 'min' },
          { op: 'max', field, as: 'max' },
        ],
        ...scope,
      });
      const values = range.groups[0]?.values;
      const min = values?.min;
      const max = values?.max;
      if (typeof min !== 'number' || typeof max !== 'number') return null;
      if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
        return { min, max, bins: [] };
      }
      const counted = await this.features.aggregateFeatures(itemId, layerKey, {
        aggs: [{ op: 'count', as: 'n' }],
        bin: { field, mode: 'count', count: HISTOGRAM_BINS },
        ...scope,
      });
      const bins: HistogramBin[] = [];
      for (const group of counted.groups) {
        const count = group.values.n;
        if (!group.bin || typeof count !== 'number') continue;
        // The outer bins are open ended; close them at the measured range.
        const lower = group.bin.lower ?? min;
        const upper = group.bin.upper ?? max;
        bins.push({ lower, upper, count });
      }
      return { min, max, bins };
    } catch {
      return null;
    }
  }

  /** The most common values of a field, most common first. */
  async commonValues(
    user: AuthUser,
    itemId: string,
    layerKey: string,
    field: string,
    limit: number,
  ): Promise<{ values: string[]; truncated: boolean } | null> {
    try {
      const scope = await this.scopeFor(user, itemId, layerKey);
      if (!scope) return null;
      const result = await this.features.aggregateFeatures(itemId, layerKey, {
        groupBy: [field],
        aggs: [{ op: 'count', as: 'n' }],
        limit,
        ...scope,
      });
      const values: string[] = [];
      for (const group of result.groups) {
        const value = group.key[field];
        if (typeof value === 'string' && value !== '') values.push(value);
      }
      return { values: values.slice(0, limit), truncated: result.truncated };
    } catch {
      return null;
    }
  }

  private async scopeFor(user: AuthUser, itemId: string, layerKey: string) {
    const item = await this.items.get(user, itemId);
    if (item.type !== 'data_layer' || item.orgId !== user.orgId) return null;
    const data = item.data as { layers?: Array<{ id?: unknown; editingPolicy?: unknown; geometryType?: unknown }> } | null;
    const layer = data?.layers?.find((entry) => entry.id === layerKey);
    if (!layer) return null;
    const shares = ((item as { shares?: ItemShare[] }).shares ?? []) as ItemShare[];
    const scope = await this.sharing.featureScopeFor(user, item as unknown as Item, shares, {
      action: 'read',
      layerPolicy: layer.editingPolicy === 'own-rows-only' ? 'own-rows-only' : 'all-rows',
    });
    if (tableHiddenByAreaLimit(layer.geometryType, scope.geoLimit)) return null;
    return featureScopeFilter(scope);
  }
}

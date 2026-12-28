// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { Crosshair } from 'lucide-react';
import type { DataCollectionData, Item, MapData } from '@gratis-gis/shared-types';
import {
  GPS_ACCURACY_MAX_M,
  GPS_ACCURACY_MIN_M,
  collectionRequiredAccuracy,
  isValidRequiredAccuracy,
} from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { ensureGpsReviewColumns } from '@/lib/gps-review-columns';
import { patchCollectionData } from './patch-collection-data';

/**
 * Whether a map layer is one the collection collects into. A collection that follows the map's marks collects
 * only into layers whose switch is stored on; an older collection keeps its rule, which leaves out only a layer
 * whose switch is stored off.
 */
export function layerIsCollected(
  layer: { interactions?: { editingEnabled?: boolean } | undefined },
  followsMarks: boolean,
): boolean {
  const on = layer.interactions?.editingEnabled;
  return followsMarks ? on === true : on !== false;
}

/**
 * The data layers a collection collects into: its targets, or the layers
 * on its map that people can add to. Reference layers the map only draws
 * (editing turned off for the field) are left alone.
 */
export async function collectionLayerIds(data: DataCollectionData): Promise<string[]> {
  const ids = new Set<string>();
  for (const tg of data.targets ?? []) ids.add(tg.dataLayerId);
  if (data.mapId) {
    const res = await fetch(`/api/portal/items/${data.mapId}`);
    if (res.ok) {
      const map = (await res.json()) as Item<MapData>;
      for (const l of map.data?.layers ?? []) {
        if (l.source?.kind !== 'data-layer') continue;
        if (!layerIsCollected(l, (data as { layerMarks?: unknown }).layerMarks === 'map')) continue;
        ids.add(l.source.itemId);
      }
    }
  }
  return [...ids];
}

/** A layer's title for a message, falling back to its id. */
async function layerTitle(id: string): Promise<string> {
  try {
    const res = await fetch(`/api/portal/items/${id}`);
    if (res.ok) return ((await res.json()) as Item).title || id;
  } catch {
    /* fall through */
  }
  return id;
}

/** Accept a decimal comma, as typed in de, es, fr and pt-BR. */
function parseMetres(text: string): number | null {
  const t = text.trim().replace(',', '.');
  return t === '' ? null : Number(t);
}

/**
 * The GPS accuracy this collection requires of points (`gpsAccuracy`).
 * Setting it also adds the two review columns to the spatial layers the
 * collection collects into, so a point captured below the requirement
 * can be found and filtered later. A person using the field app may
 * make it stricter on their own device, never looser.
 */
export function GpsAccuracyPanel({
  itemId,
  data,
  canEdit,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
}) {
  const t = useT();
  const stored = collectionRequiredAccuracy(data);
  const [text, setText] = useState(stored === null ? '' : String(stored));
  const [saving, setSaving] = useState(false);

  const trimmed = text.trim();
  const parsed = trimmed === '' ? null : parseMetres(trimmed);
  const valid = parsed === null || isValidRequiredAccuracy(parsed);

  async function save() {
    if (!valid) return;
    setSaving(true);
    try {
      const res = await patchCollectionData(itemId, {
        gpsAccuracy: { requiredM: parsed },
      });
      if (!res.ok) {
        toast.error(t('gpsAccuracy.saveFailed', { status: res.status }));
        return;
      }
      if (parsed !== null) {
        const ids = await collectionLayerIds(data);
        const results = await Promise.all(ids.map((id) => ensureGpsReviewColumns(id)));
        const failed = ids.filter((_, i) => !results[i]);
        if (failed.length > 0) {
          const names = await Promise.all(failed.map(layerTitle));
          toast.error(t('gpsAccuracy.columnsFailed', { layers: names.join(', ') }));
          return;
        }
      }
      toast.success(t('gpsAccuracy.saved'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <Crosshair className="h-3.5 w-3.5" />
        {t('gpsAccuracy.title')}
      </h3>
      <p className="mb-3 text-xs text-muted">{t('gpsAccuracy.intro')}</p>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <span className="text-ink-1">{t('gpsAccuracy.label')}</span>
          <input
            type="number"
            inputMode="decimal"
            min={GPS_ACCURACY_MIN_M}
            max={GPS_ACCURACY_MAX_M}
            step="any"
            value={text}
            disabled={!canEdit || saving}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('gpsAccuracy.none')}
            aria-invalid={!valid}
            className="h-9 w-40 rounded-md border border-border bg-surface-0 px-2 text-sm"
          />
          <span className="text-muted">{t('gpsAccuracy.unit')}</span>
        </label>
        {canEdit ? (
          <button
            type="button"
            disabled={saving || !valid}
            onClick={() => void save()}
            className="h-9 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50"
          >
            {t('gpsAccuracy.save')}
          </button>
        ) : null}
      </div>
      {!valid ? (
        <p role="alert" className="mt-2 text-xs text-danger">
          {t('gpsAccuracy.invalid', {
            min: GPS_ACCURACY_MIN_M,
            max: GPS_ACCURACY_MAX_M,
          })}
        </p>
      ) : null}
    </section>
  );
}

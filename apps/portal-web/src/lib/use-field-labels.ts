// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import type { MapLayerSource } from '@gratis-gis/shared-types';

const NONE: Record<string, string> = {};

/** The friendly names a layer schema gives its fields, by field name. Fields with no label of their own are left out. */
export function fieldLabelMap(fields: ReadonlyArray<{ name?: unknown; label?: unknown }> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields ?? []) {
    if (typeof f.name !== 'string' || typeof f.label !== 'string') continue;
    const label = f.label.trim();
    if (label && label !== f.name) out[f.name] = label;
  }
  return out;
}

/**
 * What to call a field in a chip or list: its friendly name, or "name (field)" when another field of the layer
 * has the same friendly name, so two chips can never read alike. Without a friendly name, the field name.
 */
export function fieldDisplayName(name: string, labels: Readonly<Record<string, string>>, fields: readonly string[]): string {
  const label = labels[name];
  if (!label) return name;
  return fields.some((f) => f !== name && labels[f] === label) ? `${label} (${name})` : label;
}

const cache = new Map<string, Promise<Record<string, string>>>();

function load(itemId: string, layerKey: string | undefined): Promise<Record<string, string>> {
  const key = `${itemId}:${layerKey ?? ''}`;
  let p = cache.get(key);
  if (!p) {
    p = fetch(`/api/portal/items/${encodeURIComponent(itemId)}`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((doc: { data?: { layers?: Array<{ id?: string; fields?: Array<{ name?: unknown; label?: unknown }> }> } } | null) => {
        const layers = doc?.data?.layers ?? [];
        const sub = layerKey ? layers.find((l) => l.id === layerKey) : layers[0];
        return fieldLabelMap(sub?.fields);
      })
      .catch(() => NONE);
    cache.set(key, p);
  }
  return p;
}

/**
 * The friendly names (labels) a data layer's schema gives its fields. Empty until the schema has loaded, and
 * for sources with no schema. Editors show these on field chips and in field lists, with the raw name kept
 * as small secondary text.
 */
export function useFieldLabels(source: MapLayerSource | undefined): Record<string, string> {
  const [labels, setLabels] = useState<Record<string, string>>(NONE);
  const itemId = source?.kind === 'data-layer' ? source.itemId : null;
  const layerKey = source?.kind === 'data-layer' ? source.layerKey : undefined;
  useEffect(() => {
    let live = true;
    if (!itemId) {
      setLabels(NONE);
      return;
    }
    void load(itemId, layerKey).then((l) => live && setLabels(Object.keys(l).length ? l : NONE));
    return () => {
      live = false;
    };
  }, [itemId, layerKey]);
  return labels;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField } from '@gratis-gis/shared-types';

/** field name -> (stored code -> label), for fields that carry a pick list. */
export type PopupCodeLabels = Record<string, Record<string, string>>;

interface LayerDoc {
  data?: { layers?: Array<{ id?: string; fields?: FeatureField[] }> };
}

const cache = new Map<string, Promise<PopupCodeLabels>>();

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

/** Resolve the pick-list labels (inline or shared) for one data layer. */
async function load(itemId: string, layerKey: string | undefined): Promise<PopupCodeLabels> {
  const doc = await fetchJson<LayerDoc>(`/api/portal/items/${encodeURIComponent(itemId)}`);
  const layers = doc?.data?.layers ?? [];
  const sub = (layerKey ? layers.find((l) => l.id === layerKey) : undefined) ?? (layerKey ? undefined : layers[0]);
  const out: PopupCodeLabels = {};
  for (const f of sub?.fields ?? []) {
    if (f.domain?.type === 'coded-value') {
      out[f.name] = Object.fromEntries(f.domain.values.map((v) => [String(v.code), v.label]));
    } else if (f.domain?.type === 'coded-value-ref') {
      const list = await fetchJson<{ data?: { entries?: Array<{ code?: unknown; label?: unknown }> } }>(
        `/api/portal/items/${encodeURIComponent(f.domain.pickListItemId)}`,
      );
      const map: Record<string, string> = {};
      for (const e of list?.data?.entries ?? []) {
        if (typeof e.code === 'string' && typeof e.label === 'string') map[e.code] = e.label;
      }
      if (Object.keys(map).length > 0) out[f.name] = map;
    }
  }
  return out;
}

/**
 * Pick-list labels for a data layer, cached per layer for the page's
 * life. Never rejects: a failure gives no labels, so the popup shows
 * the stored codes as before.
 */
export function loadPopupCodeLabels(itemId: string, layerKey: string | undefined): Promise<PopupCodeLabels> {
  const key = `${itemId}:${layerKey ?? ''}`;
  let p = cache.get(key);
  if (!p) {
    p = load(itemId, layerKey).catch(() => ({}));
    cache.set(key, p);
  }
  return p;
}

/** Swap stored codes for their labels; values with no label stay as stored. */
export function applyPopupCodeLabels(
  props: Record<string, unknown>,
  labels: PopupCodeLabels | undefined,
): Record<string, unknown> {
  if (!labels) return props;
  const out = { ...props };
  for (const [field, map] of Object.entries(labels)) {
    const v = out[field];
    if (typeof v === 'string' || typeof v === 'number') {
      const label = map[String(v)];
      if (label !== undefined) out[field] = label;
    }
  }
  return out;
}

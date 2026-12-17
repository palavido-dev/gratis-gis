// SPDX-License-Identifier: AGPL-3.0-or-later
import { formatFieldNumber, type FeatureField } from '@gratis-gis/shared-types';

/** field name -> (stored code -> label), for fields that carry a pick list. */
export type PopupCodes = Record<string, Record<string, string>>;

/** What a popup needs to know about a data layer's fields. */
export interface PopupCodeLabels {
  /** Pick-list labels, by field. */
  codes: PopupCodes;
  /** Display name, type and number format, by field name. */
  fields: Record<string, Pick<FeatureField, 'type' | 'label' | 'display'>>;
}

export function popupHasInfo(info: PopupCodeLabels | undefined): boolean {
  return !!info && (Object.keys(info.codes).length > 0 || Object.keys(info.fields).length > 0);
}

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
  const out: PopupCodes = {};
  const fields: PopupCodeLabels['fields'] = {};
  for (const f of sub?.fields ?? []) {
    fields[f.name] = {
      type: f.type,
      label: f.label,
      ...(f.display ? { display: f.display } : {}),
    };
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
  return { codes: out, fields };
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
    p = load(itemId, layerKey).catch(() => ({ codes: {}, fields: {} }));
    cache.set(key, p);
  }
  return p;
}

/** Swap stored codes for their labels; values with no label stay as stored. */
export function applyPopupCodeLabels(
  props: Record<string, unknown>,
  labels: PopupCodes | undefined,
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

/**
 * A number field's value as text for a popup, or null to keep the
 * caller's own text. A value with a pick-list label keeps that label,
 * so a coded 1 reads "Good", not "1".
 */
export function popupNumberText(
  info: PopupCodeLabels | undefined,
  rawProps: Record<string, unknown>,
  key: string,
  fallback: unknown,
  locale: string,
): string | null {
  const def = info?.fields[key];
  if (!def) return null;
  const raw = rawProps[key] ?? fallback;
  if (info?.codes[key]?.[String(raw)] !== undefined) return null;
  return formatFieldNumber(raw, def, locale);
}

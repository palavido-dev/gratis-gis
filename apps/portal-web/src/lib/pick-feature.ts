// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The answer of a pick-a-feature question and the words for the feature picked. Only the reference is stored
 * (`{ itemId, layerKey, featureId }`, featureId being the feature's stable global id); the label is looked up when the
 * form is shown, with the reader's own access, and is never copied into the record.
 */

import { featureName } from '@gratis-gis/form-schema';

export interface PickedFeature {
  itemId: string;
  layerKey: string;
  featureId: string;
  /** Set by the server when the person who saved it could not read the feature then. */
  unavailable?: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The reference a stored answer holds, or null when it holds none. */
export function readPick(value: unknown): PickedFeature | null {
  if (!isObject(value)) return null;
  const { itemId, layerKey, featureId } = value;
  if (typeof featureId !== 'string' || featureId.length === 0) return null;
  return {
    itemId: typeof itemId === 'string' ? itemId : '',
    layerKey: typeof layerKey === 'string' ? layerKey : '',
    featureId,
    ...(value.unavailable === true ? { unavailable: true } : {}),
  };
}

/** The answer for a feature picked on this form: the reference and nothing else. */
export function pickToAnswer(itemId: string, layerKey: string, featureId: string): { itemId: string; layerKey: string; featureId: string } {
  return { itemId, layerKey, featureId };
}

/**
 * The name of a feature: the one rule the web and both phones share (`featureName` in form-schema, checked against
 * fixtures/feature-name-cases.json everywhere). `order` is the layer's field names in its own order.
 */
export function featureLabel(properties: Record<string, unknown> | null | undefined, order: readonly string[] = []): string | null {
  return featureName(properties, order);
}

export interface SourceLayer {
  /** The key the layer's endpoints take (the layerId of /items/:id/layers/:layerId). */
  key: string;
  geometry: 'point' | 'line' | 'polygon' | 'none';
  bbox: [number, number, number, number] | null;
  /** The layer's field names in its own order, which decide a feature's name. */
  fields: string[];
}

function geometryOf(raw: unknown): SourceLayer['geometry'] {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s.includes('poly')) return 'polygon';
  if (s.includes('line')) return 'line';
  if (s.includes('point')) return 'point';
  return 'none';
}

/**
 * The layer a question reads from, out of the data layer item: the one the question names, else the first. Null when the
 * item has no such layer (the question then says so instead of guessing).
 */
export function sourceLayerOf(item: unknown, wantedKey: string | undefined): SourceLayer | null {
  if (!isObject(item)) return null;
  const data = isObject(item.data) ? item.data : {};
  const layers = Array.isArray(data.layers) ? data.layers.filter(isObject) : [];
  const pick = wantedKey
    ? layers.find((l) => l.key === wantedKey || l.id === wantedKey)
    : (layers.find((l) => typeof l.geometryType === 'string') ?? layers[0]);
  if (!pick) return null;
  const key = typeof pick.id === 'string' ? pick.id : typeof pick.key === 'string' ? pick.key : null;
  if (key === null) return null;
  const b = item.bbox;
  const bbox =
    Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === 'number' && Number.isFinite(n))
      ? ([b[0], b[1], b[2], b[3]] as [number, number, number, number])
      : null;
  const fields = (Array.isArray(pick.fields) ? pick.fields : []).flatMap((f) => (isObject(f) && typeof f.name === 'string' ? [f.name] : []));
  return { key, geometry: geometryOf(pick.geometryType), bbox, fields };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A feature's stable global id, the form the portal gives it. */
export const isFeatureId = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/**
 * The portal path of a layer, for a lookup, or null when the item id or layer key is not in the form the portal uses.
 * A saved answer is data from a record, so nothing in it is put into a request path unless it has that form (a value such
 * as ".." would otherwise move the request around the portal).
 */
export function pickLayerPath(itemId: unknown, layerKey: unknown): string | null {
  if (typeof itemId !== 'string' || !UUID_RE.test(itemId)) return null;
  // A layer key can be any text its source gave it (a space or a dot is fine), so only the keys that name no layer, or
  // that point at a directory, are refused; encoding takes care of a slash.
  if (typeof layerKey !== 'string' || layerKey === '' || layerKey === '.' || layerKey === '..') return null;
  return `/api/portal/items/${itemId}/layers/${encodeURIComponent(layerKey)}`;
}

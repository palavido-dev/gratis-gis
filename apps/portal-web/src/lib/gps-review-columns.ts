// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  GPS_ACCURACY_FIELD,
  GPS_BELOW_REQUIREMENT_FIELD,
  type DataLayerData,
  type FeatureField,
  type Item,
} from '@gratis-gis/shared-types';

/**
 * The two columns a GPS accuracy requirement needs on a spatial layer
 * (contract: plan/gps-accuracy-contract.md): the fix accuracy and the
 * below-requirement flag. Both are ordinary nullable fields, so they
 * show in the attribute table and filters like any other.
 */
export function gpsReviewFields(): FeatureField[] {
  return [
    { name: GPS_ACCURACY_FIELD, label: 'GPS accuracy (m)', type: 'number', nullable: true },
    {
      name: GPS_BELOW_REQUIREMENT_FIELD,
      label: 'Below GPS requirement',
      type: 'boolean',
      nullable: true,
    },
  ];
}

/**
 * Add the two columns to every spatial sublayer of a v3 data layer that
 * lacks them. Returns the new data when something changed, or null when
 * the layer already has them or is not a v3 layer with a spatial
 * sublayer. Existing fields are never touched. A look-alike accuracy
 * column the layer already has is left alone and `gps_accuracy_m` is
 * still added, so the portal's own column always exists.
 */
export function withGpsReviewColumns(data: DataLayerData): DataLayerData | null {
  if (data.version !== 3) return null;
  let changed = false;
  const layers = data.layers.map((layer) => {
    if (layer.geometryType === null) return layer;
    const have = new Set(layer.fields.map((f) => f.name));
    const missing = gpsReviewFields().filter((f) => !have.has(f.name));
    if (missing.length === 0) return layer;
    changed = true;
    return { ...layer, fields: [...layer.fields, ...missing] };
  });
  return changed ? { ...data, layers } : null;
}

/** Add the columns to one data layer item. Returns false when a save failed. */
export async function ensureGpsReviewColumns(dataLayerId: string): Promise<boolean> {
  const res = await fetch(`/api/portal/items/${dataLayerId}`);
  if (!res.ok) return false;
  const item = (await res.json()) as Item<DataLayerData>;
  const next = item.data ? withGpsReviewColumns(item.data as DataLayerData) : null;
  if (!next) return true;
  const save = await fetch(`/api/portal/items/${dataLayerId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: next }),
  });
  return save.ok;
}

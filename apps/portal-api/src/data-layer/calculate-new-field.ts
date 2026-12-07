// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField, FeatureFieldType } from '@gratis-gis/shared-types';

interface LayerLike {
  id?: string;
  fields?: FeatureField[];
  [key: string]: unknown;
}

/** The field type a Calculate Field output type produces. */
export function fieldTypeForOutput(outputType: 'number' | 'string' | 'boolean'): FeatureFieldType {
  return outputType;
}

/** The new destination field: nullable, labelled, no domain. */
export function newCalculatedField(
  name: string,
  outputType: 'number' | 'string' | 'boolean',
  label?: string,
): FeatureField {
  return {
    name,
    type: fieldTypeForOutput(outputType),
    label: label?.trim() || name,
    nullable: true,
  };
}

/** A copy of the item data with `field` appended to one layer. */
export function withFieldAdded(data: unknown, layerId: string, field: FeatureField): unknown {
  const d = data as { layers?: LayerLike[] };
  return {
    ...d,
    layers: (d.layers ?? []).map((l) =>
      l.id === layerId ? { ...l, fields: [...(l.fields ?? []), field] } : l,
    ),
  };
}

/** A copy of the item data with the named field removed from one layer. */
export function withFieldRemoved(data: unknown, layerId: string, name: string): unknown {
  const d = data as { layers?: LayerLike[] };
  return {
    ...d,
    layers: (d.layers ?? []).map((l) =>
      l.id === layerId ? { ...l, fields: (l.fields ?? []).filter((f) => f.name !== name) } : l,
    ),
  };
}

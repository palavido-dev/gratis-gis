// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MapLayer } from '@gratis-gis/shared-types';
import { normalizeClassBreaks } from '@/lib/renderer-classes';

/** One row of a layer's legend: a colour and the words for it. */
export interface LegendClass {
  color: string;
  label: string;
}

export interface LayerLegend {
  /** The field the classes come from, or null for a single symbol. */
  field: string | null;
  classes: LegendClass[];
}

/**
 * The classes a layer is drawn by, for the Layers list. Same labels as the
 * portal map legend (`map/legend.tsx`): a unique-values category shows its
 * value, class breaks read `< a`, `a to < b`, `>= z`, and a layer with
 * unique values ends in an "other" row for everything not listed. The
 * native apps build the same rows from the same renderer.
 *
 * Empty classes means a single symbol: the caller draws one swatch.
 */
export function layerLegend(layer: MapLayer, otherLabel: string): LayerLegend {
  const r = layer.renderer;
  if (!r) return { field: null, classes: [] };
  if (r.kind === 'unique-values' && r.field && r.categories.length > 0) {
    return {
      field: r.field,
      classes: [
        ...r.categories.map((c) => ({ color: c.color, label: c.value || '(empty)' })),
        { color: '', label: otherLabel },
      ],
    };
  }
  if (r.kind === 'class-breaks' && r.field) {
    const n = normalizeClassBreaks(r.stops, r.colors);
    if (!n) return { field: null, classes: [] };
    return {
      field: r.field,
      classes: n.colors.map((color, i) => ({
        color,
        label:
          i === 0
            ? `< ${n.stops[0]}`
            : i === n.colors.length - 1
              ? `≥ ${n.stops[n.stops.length - 1]}`
              : `${n.stops[i - 1]} to < ${n.stops[i]}`,
      })),
    };
  }
  if (
    r.kind === 'time-bins' &&
    r.field &&
    r.boundaries.length > 0 &&
    r.bins.length === r.boundaries.length + 1
  ) {
    return {
      field: r.field,
      classes: r.bins.map((bin, i) => ({
        color: bin.color,
        label:
          bin.label ||
          (i === 0
            ? `< ${r.boundaries[0]}`
            : i === r.bins.length - 1
              ? `≥ ${r.boundaries[r.boundaries.length - 1]}`
              : `${r.boundaries[i - 1]} to < ${r.boundaries[i]}`),
      })),
    };
  }
  return { field: null, classes: [] };
}

/** More classes than this fold behind "Show all". */
export const LEGEND_COLLAPSED_ROWS = 5;

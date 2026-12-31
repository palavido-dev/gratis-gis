// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MapLayer } from '@gratis-gis/shared-types';

/** The data layer a map entry draws, as "itemId|layerKey", or null for any other kind of entry. */
export function dataLayerRef(layer: MapLayer): string | null {
  const src = layer.source as { kind?: string; itemId?: string; layerKey?: string };
  if (src.kind !== 'data-layer' || typeof src.itemId !== 'string') return null;
  return `${src.itemId}|${src.layerKey ?? ''}`;
}

function ticked(layer: MapLayer): boolean {
  return layer.interactions?.editingEnabled === true;
}

/**
 * The map's other entry for the same data layer, if it has one. A layer drawn twice counts as editable when
 * either entry is ticked, so the editor tells the person what the other entry says.
 */
export function otherEntryOf(layers: MapLayer[], layer: MapLayer): MapLayer | null {
  const ref = dataLayerRef(layer);
  if (!ref) return null;
  return layers.find((l) => l.id !== layer.id && dataLayerRef(l) === ref) ?? null;
}

/**
 * Whether taking `removing` entries off the map's ticks (by unticking them, or by removing them) leaves a data
 * layer that was editable no longer editable. That is the only change crews feel, so it is the only one that asks.
 * A layer whose other entry stays ticked loses nothing.
 */
export function takesEditingAway(layers: MapLayer[], removing: ReadonlySet<string>): boolean {
  const staying = new Set<string>();
  for (const l of layers) {
    if (removing.has(l.id)) continue;
    const ref = dataLayerRef(l);
    if (ref && ticked(l)) staying.add(ref);
  }
  return layers.some((l) => {
    if (!removing.has(l.id) || !ticked(l)) return false;
    const ref = dataLayerRef(l);
    return ref !== null && !staying.has(ref);
  });
}

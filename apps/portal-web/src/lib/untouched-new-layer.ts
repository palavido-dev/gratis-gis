// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataLayerSublayer } from '@gratis-gis/shared-types';

/**
 * True when a layer is exactly what "Add layer" makes and nothing was
 * changed afterwards: default label and name, no fields, default flags,
 * no tile settings, no parent link, and no table pointing at it. The
 * builder uses it to drop such a layer when a file is imported, so the
 * empty one does not sit next to the imported one.
 */
export function isUntouchedNewLayer(
  layer: DataLayerSublayer,
  defaultLabel: string,
  defaultName: string,
  allLayers: readonly DataLayerSublayer[],
): boolean {
  return (
    layer.label === defaultLabel &&
    layer.name === defaultName &&
    layer.fields.length === 0 &&
    layer.editingEnabled === true &&
    layer.attachmentsEnabled === false &&
    (layer.editingPolicy ?? 'all-rows') === 'all-rows' &&
    (layer.assistantEdit ?? 'off') === 'off' &&
    (layer.rules ?? []).length === 0 &&
    (layer.childLayerIds ?? []).length === 0 &&
    layer.tiles === undefined &&
    layer.parentLayerId === undefined &&
    !allLayers.some((o) => o.parentLayerId === layer.id)
  );
}

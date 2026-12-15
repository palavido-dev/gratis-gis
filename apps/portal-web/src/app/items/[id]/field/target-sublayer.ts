// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Which sublayer of a data layer a collection entry stands for.
 *
 * An entry with a layer key is that sublayer. An entry without one
 * (a form-first target picked as a whole data layer) is the first
 * sublayer with a shape; when there is none, as with a form's own
 * Submissions table, a target falls back to the layer's first table.
 * A map layer never does: a map draws shapes.
 */
export function pickSublayer<T extends { id: string; geometryType: string | null }>(
  layers: readonly T[],
  layerKey: string | undefined,
  isTarget: boolean,
): T | undefined {
  if (layerKey) return layers.find((l) => l.id === layerKey);
  return layers.find((l) => l.geometryType !== null) ?? (isTarget ? layers[0] : undefined);
}

// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The house stacking rule for a map's data layers: imagery at the bottom, then polygons, then lines, then
 * points, then text labels, whatever order the author listed the layers in. A small point inside a park
 * polygon must never be hidden by it. Layers of the same kind keep the order the author gave them.
 *
 * Ranks are by MapLibre layer type, so the rule needs no knowledge of a layer's geometry.
 */
export function stackRank(id: string, type: string): number {
  if (type === 'raster' || type === 'background') return -1;
  if (type === 'fill' || type === 'fill-extrusion') return 0;
  if (type === 'line') {
    // A polygon's outline belongs with its fill, under the line layers.
    return id.endsWith('-poly-line') ? 0.5 : 1;
  }
  // A heatmap is a rendering of points, so it stacks with them.
  if (type === 'circle' || type === 'heatmap') return 2;
  return 3; // symbol: icons and labels
}

/** The same layers, bottom first, in house order. Stable: equal ranks keep their input order. */
export function houseStackOrder<T extends { id: string; type: string }>(layers: readonly T[]): T[] {
  return layers
    .map((l, i) => ({ l, i, r: stackRank(l.id, l.type) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.l);
}

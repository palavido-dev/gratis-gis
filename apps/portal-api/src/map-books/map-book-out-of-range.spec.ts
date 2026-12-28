// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MapData, MapLayer } from '@gratis-gis/shared-types';
import { outOfRangeWarning } from './map-books.controller.js';

function layer(
  id: string,
  title: string,
  scale: Partial<MapLayer['scale']> = {},
  extra: Partial<MapLayer> = {},
): MapLayer {
  return {
    id,
    title,
    visible: true,
    source: { kind: 'data-layer', itemId: 'i', layerKey: 'k' },
    scale: {
      minZoom: null,
      maxZoom: null,
      scaleWithZoom: true,
      labelsMinZoom: null,
      labelsMaxZoom: null,
      ...scale,
    },
    ...extra,
  } as unknown as MapLayer;
}

const plan = (scaleDen: number) => ({
  pages: [{ center: [-117.1, 32.7] as [number, number] }],
  scaleDen,
});
const map = (layers: MapLayer[]) => ({ layers }) as unknown as MapData;

describe('outOfRangeWarning', () => {
  it('names a layer the map hides at the book scale (1:600 is about zoom 18.7)', () => {
    const trees = layer('a', 'Trees', { maxZoom: 18 });
    expect(outOfRangeWarning(map([trees]), plan(600))).toEqual({ outOfRangeLayers: ['Trees'] });
  });

  it('names a layer whose group hides it, and a layer that is too far out for a small scale', () => {
    const group = layer('g', 'Group', { minZoom: 21 }, { source: { kind: 'group' } as never });
    const inside = layer('c', 'Inside', {}, { groupId: 'g' } as never);
    const roads = layer('r', 'Roads', { minZoom: 12 });
    expect(outOfRangeWarning(map([group, inside, roads]), plan(600))).toEqual({
      outOfRangeLayers: ['Inside'],
    });
    expect(outOfRangeWarning(map([roads]), plan(250000))).toEqual({ outOfRangeLayers: ['Roads'] });
  });

  it('says nothing for layers the scale shows, hidden layers, or an empty plan', () => {
    const shown = layer('a', 'Trees', { maxZoom: 22 });
    const off = layer('b', 'Off', { maxZoom: 5 }, { visible: false });
    expect(outOfRangeWarning(map([shown, off]), plan(600))).toEqual({});
    expect(outOfRangeWarning(map([shown]), { pages: [], scaleDen: 600 })).toEqual({});
    expect(outOfRangeWarning(null, plan(600))).toEqual({});
  });
});

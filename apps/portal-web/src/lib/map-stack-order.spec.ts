// SPDX-License-Identifier: AGPL-3.0-or-later
import { houseStackOrder } from './map-stack-order';

describe('houseStackOrder', () => {
  it('puts points over lines over polygons, whatever order the layers came in', () => {
    const out = houseStackOrder([
      { id: 'gg:pts-circle', type: 'circle' },
      { id: 'gg:park-fill', type: 'fill' },
      { id: 'gg:roads-line', type: 'line' },
      { id: 'gg:park-poly-line', type: 'line' },
      { id: 'gg:pts-label', type: 'symbol' },
    ]).map((l) => l.id);
    expect(out).toEqual([
      'gg:park-fill',
      'gg:park-poly-line',
      'gg:roads-line',
      'gg:pts-circle',
      'gg:pts-label',
    ]);
  });

  it('stacks a heatmap with points, over lines', () => {
    const out = houseStackOrder([
      { id: 'h', type: 'heatmap' },
      { id: 'l', type: 'line' },
    ]).map((l) => l.id);
    expect(out).toEqual(['l', 'h']);
  });

  it('keeps the authored order within one kind and puts imagery at the bottom', () => {
    const out = houseStackOrder([
      { id: 'a-fill', type: 'fill' },
      { id: 'img:raster', type: 'raster' },
      { id: 'b-fill', type: 'fill' },
    ]).map((l) => l.id);
    expect(out).toEqual(['img:raster', 'a-fill', 'b-fill']);
  });
});

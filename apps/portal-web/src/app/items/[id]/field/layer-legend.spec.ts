// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MapLayer } from '@gratis-gis/shared-types';
import { layerLegend } from './layer-legend';

const layer = (renderer: unknown) => ({ renderer }) as unknown as MapLayer;

describe('layerLegend', () => {
  it('lists unique values and ends with other', () => {
    const l = layerLegend(
      layer({
        kind: 'unique-values',
        field: 'condition',
        categories: [
          { value: 'Good', color: '#0a0' },
          { value: 'Poor', color: '#a00' },
        ],
      }),
      'other',
    );
    expect(l.field).toBe('condition');
    expect(l.classes.map((c) => c.label)).toEqual(['Good', 'Poor', 'other']);
    expect(l.classes[0]!.color).toBe('#0a0');
  });

  it('words class breaks as the portal legend does', () => {
    const l = layerLegend(
      layer({ kind: 'class-breaks', field: 'n', stops: [10, 20], colors: ['#1', '#2', '#3'] }),
      'other',
    );
    expect(l.classes.map((c) => c.label)).toEqual(['< 10', '10 to < 20', '≥ 20']);
  });

  it('is empty for a single symbol', () => {
    expect(layerLegend(layer({ kind: 'simple' }), 'other').classes).toEqual([]);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { DRAWING_SET_PALETTE, type DrawingFeature } from '@gratis-gis/shared-types';
import {
  readableLabelColor,
  buildArrowSdf,
  arrowTip,
  flattenDrawingSets,
  type DrawingSetForRender,
} from './drawings-overlay';

const ts = '2026-10-27T00:00:00.000Z';

function feature(
  partial: Pick<DrawingFeature, 'id' | 'kind' | 'geometry'> &
    Partial<DrawingFeature>,
): DrawingFeature {
  return {
    createdAt: ts,
    updatedAt: ts,
    ...partial,
  };
}

function set(
  partial: Partial<DrawingSetForRender> & Pick<DrawingSetForRender, 'id'>,
): DrawingSetForRender {
  return {
    id: partial.id,
    color: partial.color ?? '#ef4444',
    visible: partial.visible ?? true,
    features: partial.features ?? [],
  };
}

describe('flattenDrawingSets', () => {
  it('returns an empty collection for no sets', () => {
    const out = flattenDrawingSets([]);
    expect(out.featureCollection.features).toEqual([]);
    expect(out.hiddenSetIds).toEqual([]);
  });

  it('stamps set color onto features and skips null geometry', () => {
    const out = flattenDrawingSets([
      set({
        id: 'a',
        color: '#00ff00',
        features: [
          feature({
            id: 'f1',
            kind: 'pin',
            geometry: { type: 'Point', coordinates: [-80, 39] },
          }),
          feature({
            id: 'f2',
            kind: 'pin',
            geometry: null,
          }),
          feature({
            id: 'f3',
            kind: 'line',
            geometry: {
              type: 'LineString',
              coordinates: [
                [-80, 39],
                [-80.1, 39.1],
              ],
            },
            style: { color: '#0000ff', strokeWidth: 5 },
          }),
        ],
      }),
    ]);
    expect(out.featureCollection.features).toHaveLength(2);
    const [pin, line] = out.featureCollection.features;
    expect(pin?.properties).toMatchObject({
      setId: 'a',
      color: '#00ff00',
      kind: 'pin',
    });
    expect(line?.properties).toMatchObject({
      setId: 'a',
      color: '#0000ff',
      strokeWidth: 5,
      kind: 'line',
    });
    expect(out.hiddenSetIds).toEqual([]);
  });

  it('lists hidden set ids without dropping their features from the FC', () => {
    const out = flattenDrawingSets([
      set({
        id: 'vis',
        visible: true,
        features: [
          feature({
            id: 'p1',
            kind: 'pin',
            geometry: { type: 'Point', coordinates: [0, 0] },
          }),
        ],
      }),
      set({
        id: 'hid',
        visible: false,
        features: [
          feature({
            id: 'p2',
            kind: 'pin',
            geometry: { type: 'Point', coordinates: [1, 1] },
          }),
        ],
      }),
    ]);
    expect(out.hiddenSetIds).toEqual(['hid']);
    expect(out.featureCollection.features.map((f) => f.id)).toEqual([
      'p1',
      'p2',
    ]);
  });

  it('emits an arrow-head tip point for arrow features', () => {
    const out = flattenDrawingSets([
      set({
        id: 'a',
        features: [
          feature({
            id: 'arr1',
            kind: 'arrow',
            geometry: {
              type: 'LineString',
              coordinates: [
                [0, 0],
                [0, 1],
              ],
            },
            label: 'go',
          }),
          feature({
            id: 'txt1',
            kind: 'text',
            geometry: { type: 'Point', coordinates: [2, 2] },
            label: 'Depot',
          }),
        ],
      }),
    ]);
    expect(out.featureCollection.features.map((f) => f.id)).toEqual([
      'arr1',
      'arr1:tip',
      'txt1',
    ]);
    const tip = out.featureCollection.features[1];
    expect(tip?.properties).toMatchObject({
      kind: 'arrow-head',
      bearing: 0,
    });
    expect(tip?.geometry).toEqual({ type: 'Point', coordinates: [0, 1] });
    expect(out.featureCollection.features[2]?.properties).toMatchObject({
      kind: 'text',
      label: 'Depot',
    });
  });
});

describe('arrowTip', () => {
  it('returns null for non-lines', () => {
    expect(arrowTip({ type: 'Point', coordinates: [0, 0] })).toBeNull();
  });

  it('computes bearing east as ~90', () => {
    const tip = arrowTip({
      type: 'LineString',
      coordinates: [
        [0, 0],
        [1, 0],
      ],
    });
    expect(tip?.coordinates).toEqual([1, 0]);
    expect(tip?.bearing).toBeCloseTo(90, 5);
  });

  it('takes the bearing in the Mercator plane away from the equator', () => {
    // Equal degree steps at 51 N run flatter than 45 degrees on a
    // Mercator map, because a degree of longitude is shorter there.
    const tip = arrowTip({
      type: 'LineString',
      coordinates: [
        [0, 51],
        [0.01, 51.01],
      ],
    });
    const expected =
      (Math.atan2(0.01 * Math.cos((51.005 * Math.PI) / 180), 0.01) * 180) /
      Math.PI;
    expect(tip?.bearing).toBeCloseTo(expected, 1);
    expect(tip!.bearing).toBeLessThan(40);
  });
});

describe('buildArrowSdf', () => {
  it('is solid at the centre and clear in the corner, with no font needed', () => {
    const { width, data } = buildArrowSdf();
    const a = (x: number, y: number) => data[(y * width + x) * 4 + 3]!;
    expect(a(24, 30)).toBeGreaterThan(191);
    expect(a(0, 0)).toBeLessThan(10);
  });
});

describe('readableLabelColor', () => {
  const ratio = (hex: string): number => {
    const n = parseInt(hex.slice(1), 16);
    const lin = (v: number): number => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    const l = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
    return 1.05 / (l + 0.05);
  };

  it('brings every colour in the drawing palette to 4.5:1 on the white halo', () => {
    for (const color of DRAWING_SET_PALETTE) {
      expect(ratio(readableLabelColor(color))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('leaves a colour that is already dark enough alone', () => {
    expect(readableLabelColor('#111827')).toBe('#111827');
  });

  it('keeps the hue: the darkened colour is a shade, not grey', () => {
    const out = readableLabelColor('#ef4444');
    expect(parseInt(out.slice(1, 3), 16)).toBeGreaterThan(parseInt(out.slice(3, 5), 16) * 2);
  });

  it('passes through anything that is not a six digit hex', () => {
    expect(readableLabelColor('red')).toBe('red');
  });

  it('stamps the label colour on each feature and keeps the true colour', () => {
    const out = flattenDrawingSets([
      {
        id: 's',
        color: '#eab308',
        visible: true,
        features: [{ id: 'a', kind: 'text', label: 'Hi', geometry: { type: 'Point', coordinates: [0, 0] } } as DrawingFeature],
      },
    ]);
    const p = out.featureCollection.features[0]!.properties!;
    expect(p.color).toBe('#eab308');
    expect(ratio(p.textColor as string)).toBeGreaterThanOrEqual(4.5);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import type { MapLayer } from '@gratis-gis/shared-types';
import { addPaintForLayer, resolveLayerStyle } from '@/app/print-preview/[templateId]/snapshot-paint';

/** A map as a script saves it: no style, no renderer. */
const bareLayer = {
  id: 'points',
  title: 'Points',
  visible: true,
  opacity: 1,
  source: { kind: 'data-layer', itemId: 'x', layerKey: 'points' },
} as unknown as MapLayer;

function fakeMap() {
  const added: Array<{ id: string; type: string; paint?: Record<string, unknown> }> = [];
  const map = {
    addLayer: (l: { id: string; type: string; paint?: Record<string, unknown> }) => {
      added.push(l);
    },
    getLayer: () => undefined,
  };
  return { map: map as never, added };
}

describe('resolveLayerStyle', () => {
  it('fills every family when the layer has no style', () => {
    const s = resolveLayerStyle(undefined);
    expect(s.point.color).toBeTruthy();
    expect(s.line.width).toBeGreaterThan(0);
    expect(s.polygon.fillColor).toBeTruthy();
  });

  it('keeps what the owner set and fills the rest of that family', () => {
    const s = resolveLayerStyle({ point: { color: '#ff0000' } } as never);
    expect(s.point.color).toBe('#ff0000');
    expect(s.point.radius).toBeGreaterThan(0);
    expect(s.polygon.fillColor).toBeTruthy();
  });
});

describe('addPaintForLayer', () => {
  it('draws a layer saved without a style instead of throwing', () => {
    const { map, added } = fakeMap();
    expect(() => addPaintForLayer(map, 'src', 'points', bareLayer)).not.toThrow();
    expect(added.map((l) => l.type)).toEqual(
      expect.arrayContaining(['fill', 'line', 'circle']),
    );
  });
});

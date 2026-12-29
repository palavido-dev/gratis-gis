// SPDX-License-Identifier: AGPL-3.0-or-later
import { featureLabel, isFeatureId, pickLayerPath, pickToAnswer, readPick, sourceLayerOf } from './pick-feature';

describe('readPick', () => {
  it('reads the reference and the server mark', () => {
    expect(readPick({ itemId: 'i', layerKey: 'l', featureId: 'f' })).toEqual({ itemId: 'i', layerKey: 'l', featureId: 'f' });
    expect(readPick({ itemId: 'i', layerKey: 'l', featureId: 'f', unavailable: true })?.unavailable).toBe(true);
  });
  it('reads nothing from an answer without a feature', () => {
    expect(readPick(null)).toBeNull();
    expect(readPick('x')).toBeNull();
    expect(readPick({ itemId: 'i', layerKey: 'l' })).toBeNull();
    expect(readPick({ featureId: '' })).toBeNull();
  });
});

describe('pickToAnswer', () => {
  it('holds the reference and nothing else', () => {
    expect(Object.keys(pickToAnswer('i', 'l', 'f')).sort()).toEqual(['featureId', 'itemId', 'layerKey']);
  });
});

describe('featureLabel', () => {
  it('uses the first filled text or number, skipping system keys', () => {
    expect(featureLabel({ _global_id: 'x', name: '  ', asset: 'Hydrant 12', other: 'z' })).toBe('Hydrant 12');
    expect(featureLabel({ id: 7 })).toBe('7');
  });
  it('shortens a long value and gives nothing for an empty feature', () => {
    expect(featureLabel({ a: 'x'.repeat(100) })?.length).toBe(60);
    expect(featureLabel({ _a: 'x', b: null, c: true })).toBeNull();
    expect(featureLabel(null)).toBeNull();
  });
});

describe('sourceLayerOf', () => {
  const item = { bbox: [-81, 38, -80, 39], data: { layers: [{ id: 'a', geometryType: 'Polygon' }, { id: 'b', key: 'bk', geometryType: 'point' }] } };
  it('takes the named layer, else the first', () => {
    expect(sourceLayerOf(item, 'bk')).toEqual({ key: 'b', geometry: 'point', bbox: [-81, 38, -80, 39] });
    expect(sourceLayerOf(item, undefined)?.key).toBe('a');
    expect(sourceLayerOf(item, undefined)?.geometry).toBe('polygon');
  });
  it('gives nothing when there is no such layer', () => {
    expect(sourceLayerOf(item, 'zz')).toBeNull();
    expect(sourceLayerOf({ data: {} }, undefined)).toBeNull();
    expect(sourceLayerOf(null, undefined)).toBeNull();
  });
});

describe('pickLayerPath', () => {
  const item = '0192f3a4-7b1c-7d2e-8f90-a1b2c3d4e5f6';
  it('builds the path for an item id and layer key in the portal form', () => {
    expect(pickLayerPath(item, 'sites')).toBe(`/api/portal/items/${item}/layers/sites`);
    expect(pickLayerPath(item, 'layer_0-b')).toBe(`/api/portal/items/${item}/layers/layer_0-b`);
  });
  it('keeps a layer key with a space or a dot, encoded', () => {
    expect(pickLayerPath(item, 'Water mains')).toBe(`/api/portal/items/${item}/layers/Water%20mains`);
    expect(pickLayerPath(item, 'parcels.2024')).toBe(`/api/portal/items/${item}/layers/parcels.2024`);
    expect(pickLayerPath(item, 'a/b')).toBe(`/api/portal/items/${item}/layers/a%2Fb`);
  });
  it('refuses anything that could move the request around the portal', () => {
    expect(pickLayerPath('..', 'sites')).toBeNull();
    expect(pickLayerPath(item, '..')).toBeNull();
    expect(pickLayerPath(item, '.')).toBeNull();
    expect(pickLayerPath(item, '')).toBeNull();
    expect(pickLayerPath('', 'sites')).toBeNull();
    expect(pickLayerPath(`${item}/x`, 'sites')).toBeNull();
    expect(pickLayerPath(undefined, 'sites')).toBeNull();
    expect(pickLayerPath(item, 7)).toBeNull();
  });
});

describe('isFeatureId', () => {
  it('accepts a global id and nothing else', () => {
    expect(isFeatureId('0192f3a4-7b1c-7d2e-8f90-a1b2c3d4e5f6')).toBe(true);
    expect(isFeatureId('..')).toBe(false);
    expect(isFeatureId('1,2')).toBe(false);
    expect(isFeatureId('')).toBe(false);
    expect(isFeatureId(5)).toBe(false);
  });
});

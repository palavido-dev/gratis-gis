// SPDX-License-Identifier: AGPL-3.0-or-later
import { featureLabel, pickToAnswer, readPick, sourceLayerOf } from './pick-feature';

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
  it('is the shared name rule (its cases live with form-schema)', () => {
    expect(featureLabel({ id: 'A-1', asset_type: 'Valve', name: 'Main valve' }, ['asset_type', 'id', 'name'])).toBe('Main valve');
    expect(featureLabel({ id: 7, ok: true, _a: 'x' })).toBeNull();
    expect(featureLabel(null)).toBeNull();
  });
});

describe('sourceLayerOf', () => {
  const item = { bbox: [-81, 38, -80, 39], data: { layers: [{ id: 'a', geometryType: 'Polygon' }, { id: 'b', key: 'bk', geometryType: 'point' }] } };
  it('takes the named layer, else the first', () => {
    expect(sourceLayerOf(item, 'bk')).toEqual({ key: 'b', geometry: 'point', bbox: [-81, 38, -80, 39], fields: [] });
    expect(sourceLayerOf(item, undefined)?.key).toBe('a');
    expect(sourceLayerOf(item, undefined)?.geometry).toBe('polygon');
  });
  it('gives nothing when there is no such layer', () => {
    expect(sourceLayerOf(item, 'zz')).toBeNull();
    expect(sourceLayerOf({ data: {} }, undefined)).toBeNull();
    expect(sourceLayerOf(null, undefined)).toBeNull();
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEFAULT_LAYER_RENDERER, DEFAULT_LAYER_STYLE } from '@gratis-gis/shared-types';
import { layerRendererOrDefault, layerStyleOrDefault } from './map-layer-paint';

describe('layerStyleOrDefault', () => {
  it('gives the default style to a layer that has none', () => {
    expect(layerStyleOrDefault({})).toEqual(DEFAULT_LAYER_STYLE);
    expect(layerStyleOrDefault({ style: null })).toEqual(DEFAULT_LAYER_STYLE);
  });

  it('merges a partial style per geometry, so style.line and style.polygon always exist', () => {
    const out = layerStyleOrDefault({ style: { point: { color: '#ff0000' } } } as never);
    expect(out.point.color).toBe('#ff0000');
    expect(out.point.radius).toBe(DEFAULT_LAYER_STYLE.point.radius);
    expect(out.line.color).toBe(DEFAULT_LAYER_STYLE.line.color);
    expect(out.polygon.fillColor).toBe(DEFAULT_LAYER_STYLE.polygon.fillColor);
  });

  it('keeps a complete style as it is', () => {
    const style = {
      point: { ...DEFAULT_LAYER_STYLE.point, color: '#111111' },
      line: { ...DEFAULT_LAYER_STYLE.line, color: '#222222' },
      polygon: { ...DEFAULT_LAYER_STYLE.polygon, fillColor: '#333333' },
    };
    const out = layerStyleOrDefault({ style });
    expect(out.point.color).toBe('#111111');
    expect(out.line.color).toBe('#222222');
    expect(out.polygon.fillColor).toBe('#333333');
  });

  it('works on a copy: the shared default is never changed', () => {
    const out = layerStyleOrDefault({ style: { point: { color: '#ff0000' } } } as never);
    out.point.radius = 99;
    expect(DEFAULT_LAYER_STYLE.point.radius).not.toBe(99);
  });
});

describe('layerRendererOrDefault', () => {
  it('is the simple renderer when none was saved, and the saved one otherwise', () => {
    expect(layerRendererOrDefault({})).toEqual(DEFAULT_LAYER_RENDERER);
    const saved = { kind: 'unique-values', field: 'status', categories: [] } as never;
    expect(layerRendererOrDefault({ renderer: saved })).toBe(saved);
  });
});

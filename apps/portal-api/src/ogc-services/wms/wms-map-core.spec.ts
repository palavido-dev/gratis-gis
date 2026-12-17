// SPDX-License-Identifier: AGPL-3.0-or-later
import { esriSchema } from '../../featureserver/esri-fields.js';
import { OgcServiceError } from '../ogc-exception.js';
import { DEFAULT_TILE_STYLE } from '../render/tile-render.js';
import { classColor, filterWhere, hexColor, mapDataLayers, mapLayerName, parseMapLayerName, rendererField, styleOf, withColor, type MapLayerLike } from './wms-map-core.js';

const MAP_ID = '9a9a9a9a-1111-4222-8333-444455556666';
const base: MapLayerLike = { id: 'l1', title: 'T', opacity: 1, itemId: 'i', layerKey: null, style: {}, renderer: null, filter: null, queryable: true, unsupported: null };
const schema = esriSchema([{ name: 'name', type: 'string' }, { name: 'lanes', type: 'number', storage: { numberKind: 'integer' } }]);

describe('names', () => {
  it('round trips and refuses other shapes', () => {
    expect(parseMapLayerName(mapLayerName(MAP_ID, 'abc-1'))).toEqual({ mapId: MAP_ID, layerId: 'abc-1' });
    expect(parseMapLayerName(`M${MAP_ID}__x`)).toEqual({ mapId: MAP_ID, layerId: 'x' });
    expect(parseMapLayerName(`gg:L${MAP_ID}__x`)).toBeNull();
    expect(parseMapLayerName(`gg:M${MAP_ID}__x"y`)).toBeNull();
  });
});

describe('mapDataLayers', () => {
  it('keeps data layer sources in map order, and drops external, relate and malformed layers', () => {
    const data = {
      layers: [
        { id: 'a', title: 'A', opacity: 2, source: { kind: 'data-layer', itemId: 'i1', layerKey: 'k' } },
        { id: 'b', source: { kind: 'geojson-url', url: 'x' } },
        { id: 'c', source: { kind: 'data-layer', itemId: 'i2', via: { x: 1 } } },
        { id: 'bad id', source: { kind: 'data-layer', itemId: 'i3' } },
        { id: 'd', source: { kind: 'data-layer', itemId: 'i4' } },
        null,
      ],
    };
    const out = mapDataLayers(data);
    expect(out.map((l) => l.id)).toEqual(['a', 'd']);
    expect(out[0]).toMatchObject({ itemId: 'i1', layerKey: 'k', opacity: 1, title: 'A' });
    expect(out[1]).toMatchObject({ layerKey: null, title: 'd', opacity: 1 });
    expect(out[0]).toMatchObject({ queryable: true, unsupported: null });
    expect(mapDataLayers(null)).toEqual([]);
    expect(mapDataLayers({ layers: 'x' })).toEqual([]);
  });
});

describe('style and colour', () => {
  it('reads the map style, with short hex expanded and anything else falling back', () => {
    expect(hexColor('#abc', '#000000')).toBe('#aabbcc');
    expect(hexColor('rgba(1,2,3,0.5)', '#111111')).toBe('#111111');
    const s = styleOf({ ...base, style: { polygon: { fillColor: '#FF0000', fillOpacity: 9, strokeColor: 'red', strokeWidth: 3 }, point: { radius: 99 } } });
    expect(s.fillColor).toBe('#ff0000');
    expect(s.fillOpacity).toBe(1);
    expect(s.outlineColor).toBe(DEFAULT_TILE_STYLE.outlineColor);
    expect(s.outlineWidth).toBe(3);
    expect(s.pointRadius).toBe(40);
    expect(styleOf(base)).toEqual(DEFAULT_TILE_STYLE);
  });
  it('applies a class colour to fill, line and point and keeps outlines', () => {
    const s = withColor(DEFAULT_TILE_STYLE, '#123456');
    expect(s).toMatchObject({ fillColor: '#123456', lineColor: '#123456', pointColor: '#123456', outlineColor: DEFAULT_TILE_STYLE.outlineColor });
  });
  it('colours by unique value and by class break', () => {
    const uv = { ...base, renderer: { kind: 'unique-values', field: 'name', categories: [{ value: 'a', color: '#ff0000' }, { value: '2', color: '#00ff00' }] } };
    expect(rendererField(uv)).toBe('name');
    expect(classColor(uv, 'a')).toBe('#ff0000');
    expect(classColor(uv, 2)).toBe('#00ff00');
    expect(classColor(uv, 'zzz')).toBeNull();
    expect(classColor(uv, null)).toBeNull();
    const cb = { ...base, renderer: { kind: 'class-breaks', field: 'lanes', stops: [2, 4], colors: ['#111111', '#222222', '#333333'] } };
    expect(classColor(cb, 1)).toBe('#111111');
    expect(classColor(cb, 2)).toBe('#222222');
    expect(classColor(cb, '5')).toBe('#333333');
    expect(classColor(cb, 'x')).toBeNull();
    // unsorted and repeated stops colour as the web map does, and a missing value reads as 0
    const messy = { ...base, renderer: { kind: 'class-breaks', field: 'lanes', stops: [4, 2, 4], colors: ['#111111', '#333333', '#222222', '#999999'] } };
    expect(classColor(messy, 1)).toBe('#111111');
    expect(classColor(messy, 3)).toBe('#222222');
    expect(classColor(messy, 9)).toBe('#333333');
    expect(classColor(messy, null)).toBe('#111111');
    expect(classColor({ ...base, renderer: { kind: 'class-breaks', field: 'f', stops: [-1], colors: ['#111111', '#222222'] } }, null)).toBe('#222222');
    expect(rendererField({ ...base, renderer: { kind: 'simple' } })).toBeNull();
    expect(classColor({ ...base, renderer: { kind: 'simple' } }, 1)).toBeNull();
  });
});

describe('filterWhere', () => {
  const f = (clauses: unknown[], combinator = 'all') => filterWhere({ ...base, filter: { combinator, clauses } }, schema);
  it('refuses a map layer that has a time filter, as it does a filter it cannot express', () => {
    expect(() => filterWhere({ ...base, unsupported: 'a time filter' }, schema)).toThrow(expect.objectContaining({ code: 'OptionNotSupported' }));
  });
  it('only treats a time range with a bound, or a geographic clip, as something it cannot draw', () => {
    const layer = (extra: Record<string, unknown>) => mapDataLayers({ layers: [{ id: 'a', source: { kind: 'data-layer', itemId: 'i' }, ...extra }] })[0]!;
    expect(layer({ timeFilter: { field: 'when' } }).unsupported).toBeNull();
    expect(layer({ timeFilter: { field: 'when', from: '2020-01-01' } }).unsupported).toBe('a time filter');
    expect(layer({ timeFilter: { field: 'when', to: '2021-01-01' } }).unsupported).toBe('a time filter');
    expect(layer({ boundaryFilterItemId: '9a9a9a9a-1111-4222-8333-444455556666' }).unsupported).toBe('a geographic clip');
  });
  it('has no filter when there are no clauses', () => {
    expect(filterWhere(base, schema)).toBeNull();
    expect(f([])).toBeNull();
  });
  it('maps comparisons with the field type, null tests and contains', () => {
    expect(f([{ field: 'lanes', op: '>=', value: '2' }])).toEqual({ t: 'cmp', op: '>=', field: { name: 'lanes' }, value: { kind: 'number', value: 2 } });
    expect(f([{ field: 'name', op: '==', value: 'x' }])).toMatchObject({ t: 'cmp', op: '=' });
    expect(f([{ field: 'name', op: 'is-not-null', value: '' }])).toEqual({ t: 'null', field: { name: 'name' }, negated: true });
    expect(f([{ field: 'name', op: 'contains', value: '50%_a' }])).toMatchObject({ t: 'like', pattern: '%50\\%\\_a%', escape: '\\' });
  });
  it('joins clauses with all (and) or any (or)', () => {
    const clauses = [{ field: 'name', op: '==', value: 'a' }, { field: 'name', op: '==', value: 'b' }];
    expect(f(clauses)).toMatchObject({ t: 'and' });
    expect(f(clauses, 'any')).toMatchObject({ t: 'or' });
  });
  it('refuses what it cannot express rather than drawing more than the map shows', () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e instanceof OgcServiceError ? e.code : 'other';
      }
      return 'none';
    };
    expect(code(() => f([{ field: 'name', op: 'in', value: 'a,b' }]))).toBe('OptionNotSupported');
    expect(code(() => f([{ field: 'ghost', op: '==', value: 'a' }]))).toBe('OptionNotSupported');
    expect(code(() => f([{ nonsense: true }]))).toBe('OptionNotSupported');
  });
});

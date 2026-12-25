// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ExportAgoMessage } from '@gratis-gis/shared-types';
import { buildWebMap, definitionExpression, nextBelow, rendererFor, zoomToScale, type SentLayer } from './esri-webmap.js';

const FIELDS: SentLayer['fields'] = [
  { source: 'Name', target: 'Name', numeric: false },
  { source: 'psi', target: 'psi', numeric: true },
  { source: 'Site Name', target: 'Site_Name', numeric: false },
];

type Clause = { field?: string; op?: string; value?: unknown };
const expr = (clauses: Clause[], combinator: string = 'all', fields = FIELDS) => {
  const notes: ExportAgoMessage[] = [];
  const out = definitionExpression({ combinator, clauses }, fields, notes, 'L');
  return { out, notes: notes.map((n) => n.text) };
};

describe('definition expressions', () => {
  it.each<[string, Clause, string]>([
    ['text equals', { field: 'Name', op: '==', value: 'H1' }, "Name = 'H1'"],
    ['number equals', { field: 'psi', op: '==', value: '60' }, 'psi = 60'],
    ['number equals, written oddly', { field: 'psi', op: '==', value: ' 0x10 ' }, 'psi = 16'],
    ['not equal keeps empty values, as the map does', { field: 'Name', op: '!=', value: 'H1' }, "(Name <> 'H1' OR Name IS NULL)"],
    ['number not equal keeps empty values', { field: 'psi', op: '!=', value: '5' }, '(psi <> 5 OR psi IS NULL)'],
    ['greater than on a number', { field: 'psi', op: '>', value: '50' }, 'psi > 50'],
    ['at most on a number', { field: 'psi', op: '<=', value: '1.5' }, 'psi <= 1.5'],
    ['is empty', { field: 'Name', op: 'is-null' }, 'Name IS NULL'],
    ['is not empty', { field: 'Name', op: 'is-not-null' }, 'Name IS NOT NULL'],
    ['uses the name ArcGIS holds', { field: 'Site Name', op: '==', value: 'x' }, "Site_Name = 'x'"],
  ])('%s', (_name, clause, want) => {
    const { out, notes } = expr([clause]);
    expect(out).toBe(want);
    expect(notes).toEqual([]);
  });

  it('doubles a quote so a value cannot end the string', () => {
    expect(expr([{ field: 'Name', op: '==', value: "x' OR '1'='1" }]).out).toBe("Name = 'x'' OR ''1''=''1'");
    expect(expr([{ field: 'Name', op: '==', value: "'; DROP TABLE t; --" }]).out).toBe("Name = '''; DROP TABLE t; --'");
  });

  it('matches text without regard to case, and escapes the wildcard characters', () => {
    expect(expr([{ field: 'Name', op: 'contains', value: 'ab' }]).out).toBe("UPPER(Name) LIKE UPPER('%ab%') ESCAPE '\\'");
    expect(expr([{ field: 'Name', op: 'contains', value: '50%_a\\b' }]).out).toBe("UPPER(Name) LIKE UPPER('%50\\%\\_a\\\\b%') ESCAPE '\\'");
    expect(expr([{ field: 'Name', op: 'contains', value: "o'brien" }]).out).toBe("UPPER(Name) LIKE UPPER('%o''brien%') ESCAPE '\\'");
    // An empty value matches everything with a value, as it does here.
    expect(expr([{ field: 'Name', op: 'contains', value: '' }]).out).toBe("UPPER(Name) LIKE UPPER('%%') ESCAPE '\\'");
  });

  it('joins several clauses with the combinator, each in brackets', () => {
    const clauses = [
      { field: 'Name', op: '==', value: 'a' },
      { field: 'psi', op: '>', value: '5' },
    ];
    expect(expr(clauses, 'all').out).toBe("(Name = 'a') AND (psi > 5)");
    expect(expr(clauses, 'any').out).toBe("(Name = 'a') OR (psi > 5)");
  });

  it('has no filter for none', () => {
    expect(definitionExpression(null, FIELDS, [], 'L')).toBeNull();
    expect(definitionExpression({ clauses: [] }, FIELDS, [], 'L')).toBeNull();
  });

  it.each<[string, Clause, RegExp]>([
    ['a comparison on a text field', { field: 'Name', op: '>', value: '5' }, /compares the text field "Name"/],
    ['a comparison with a word', { field: 'psi', op: '>=', value: 'high' }, /not a number/],
    ['a comparison with nothing', { field: 'psi', op: '<', value: '' }, /not a number/],
    ['a number field equal to a word', { field: 'psi', op: '==', value: 'abc' }, /not a number/],
    ['a number field not equal to a word', { field: 'psi', op: '!=', value: 'abc' }, /not a number/],
    ['a number field equal to infinity', { field: 'psi', op: '==', value: 'Infinity' }, /not a number/],
    ['a field that was not sent', { field: 'ghost', op: '==', value: 'x' }, /"ghost", which was not sent/],
    ['an operator with no ArcGIS form', { field: 'Name', op: 'in', value: 'a' }, /operator "in"/],
  ])('drops the whole filter and says so for %s', (_n, clause, why) => {
    const { out, notes } = expr([clause]);
    expect(out).toBeNull();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(why);
    expect(notes[0]).toMatch(/shows more than it does here/);
  });

  it('drops all of a filter when one clause cannot be said, not just that clause', () => {
    const { out } = expr([
      { field: 'Name', op: '==', value: 'a' },
      { field: 'Name', op: '>', value: '3' },
    ]);
    expect(out).toBeNull();
  });

  it('never lets a column name reach the SQL unless it is a plain name', () => {
    const bad: SentLayer['fields'] = [{ source: 'x', target: "a; DROP TABLE t", numeric: false }];
    expect(expr([{ field: 'x', op: '==', value: '1' }], 'all', bad).out).toBeNull();
  });
});

describe('next double below', () => {
  it.each([1, 5, 0.1, 100, 1e-9, 12345.678, -1, -0.5, -1e10, 3.5e300])('is the largest double below %p', (v) => {
    const below = nextBelow(v);
    expect(below).toBeLessThan(v);
    // Nothing fits between them: the midpoint rounds to one end.
    const mid = below / 2 + v / 2;
    expect(mid === below || mid === v).toBe(true);
  });

  it('steps below zero to the smallest negative double', () => {
    expect(nextBelow(0)).toBe(-Number.MIN_VALUE);
  });

  it('leaves infinity and not-a-number alone', () => {
    expect(nextBelow(Infinity)).toBe(Infinity);
    expect(Number.isNaN(nextBelow(NaN))).toBe(true);
  });
});

describe('class breaks', () => {
  const layer = (renderer: Record<string, unknown>) => ({
    id: 'l',
    title: 'L',
    legendGeometry: 'polygon',
    style: { polygon: { fillColor: '#111111', fillOpacity: 1, strokeColor: '#000000', strokeWidth: 1 } },
    renderer,
  });
  const build = (renderer: Record<string, unknown>, fields = FIELDS) => {
    const notes: ExportAgoMessage[] = [];
    const out = rendererFor(layer(renderer), 'polygon', fields, notes, 'L') as Record<string, any>;
    return { out, notes: notes.map((n) => n.text) };
  };

  it('makes one class per colour, with each edge value in the upper class', () => {
    const { out, notes } = build({ kind: 'class-breaks', field: 'psi', stops: [10, 20], colors: ['#ff0000', '#00ff00', '#0000ff'] });
    expect(notes).toEqual([]);
    expect(out.type).toBe('classBreaks');
    expect(out.field).toBe('psi');
    const infos = out.classBreakInfos as Array<{ classMinValue: number; classMaxValue: number; label: string }>;
    expect(infos).toHaveLength(3);
    expect(infos[0]).toMatchObject({ classMinValue: -Number.MAX_VALUE, classMaxValue: nextBelow(10), label: '< 10' });
    expect(infos[1]).toMatchObject({ classMinValue: 10, classMaxValue: nextBelow(20), label: '10 to < 20' });
    expect(infos[2]).toMatchObject({ classMinValue: 20, classMaxValue: Number.MAX_VALUE, label: '>= 20' });
    // No gap: every class starts where the one below ends, to the last double.
    expect(nextBelow(infos[1]!.classMinValue)).toBeGreaterThanOrEqual(infos[0]!.classMaxValue);
    // Survives the trip through JSON exactly.
    expect(JSON.parse(JSON.stringify(infos))).toEqual(infos);
    expect(JSON.stringify(infos)).not.toContain('null');
  });

  it.each<[string, Record<string, unknown>]>([
    ['more colours than classes', { kind: 'class-breaks', field: 'psi', stops: [10], colors: ['#f00', '#0f0', '#00f'] }],
    ['fewer colours than classes', { kind: 'class-breaks', field: 'psi', stops: [10, 20, 30], colors: ['#f00', '#0f0'] }],
    ['no breaks', { kind: 'class-breaks', field: 'psi', stops: [], colors: ['#f00'] }],
    ['unsorted breaks', { kind: 'class-breaks', field: 'psi', stops: [20, 10], colors: ['#f00', '#0f0', '#00f'] }],
    ['equal breaks', { kind: 'class-breaks', field: 'psi', stops: [10, 10], colors: ['#f00', '#0f0', '#00f'] }],
    ['a break that is not finite', { kind: 'class-breaks', field: 'psi', stops: [10, NaN], colors: ['#f00', '#0f0', '#00f'] }],
    ['a break that is a word', { kind: 'class-breaks', field: 'psi', stops: [10, 'x'], colors: ['#f00', '#0f0', '#00f'] }],
    ['a text field', { kind: 'class-breaks', field: 'Name', stops: [10], colors: ['#f00', '#0f0'] }],
  ])('uses one colour and says so for %s', (_n, renderer) => {
    const { out, notes } = build(renderer);
    expect(out.type).toBe('simple');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/colour classes are not usable/);
  });

  it('uses one colour when the field was not sent', () => {
    const { out, notes } = build({ kind: 'class-breaks', field: 'ghost', stops: [1], colors: ['#f00', '#0f0'] });
    expect(out.type).toBe('simple');
    expect(notes[0]).toMatch(/"ghost", which was not sent/);
  });

  it('makes unique values from the categories', () => {
    const { out } = build({ kind: 'unique-values', field: 'Name', categories: [{ value: 'a', color: '#ff0000' }, { value: 'b', color: '#00ff00' }] });
    expect(out.type).toBe('uniqueValue');
    expect(out.field1).toBe('Name');
    expect(out.uniqueValueInfos.map((u: { value: string }) => u.value)).toEqual(['a', 'b']);
  });
});

describe('web map addresses', () => {
  const ctx = (basemap: Parameters<typeof buildWebMap>[0]['ctx']['basemap']) => ({ sent: () => null, titleOf: () => null, basemap });
  const rest = (url: string) => ({
    layers: [{ id: 'r', title: 'Outside', source: { kind: 'arcgis-rest', url, layerId: 3, serviceType: 'FeatureServer' } }],
  });

  it('takes a token out of a service address and says so', () => {
    const r = buildWebMap({ mapTitle: 'M', data: rest('https://x.example/arcgis/rest/services/S/FeatureServer?token=abc123'), ctx: ctx(null) });
    const layer = (r.webMap.operationalLayers as Array<{ url: string }>)[0]!;
    expect(layer.url).toBe('https://x.example/arcgis/rest/services/S/FeatureServer/3');
    expect(JSON.stringify(r.webMap)).not.toContain('abc123');
    expect(r.notes.map((n) => n.text).join(' ')).toMatch(/credential was taken out of the layer's web address/);
  });

  it('takes a user and password out too', () => {
    const r = buildWebMap({ mapTitle: 'M', data: rest('https://bob:pw@x.example/FeatureServer'), ctx: ctx(null) });
    expect(JSON.stringify(r.webMap)).not.toMatch(/bob|pw@/);
  });

  it('leaves a clean address as written', () => {
    const r = buildWebMap({ mapTitle: 'M', data: rest('https://x.example/arcgis/rest/services/S/FeatureServer/'), ctx: ctx(null) });
    expect((r.webMap.operationalLayers as Array<{ url: string }>)[0]!.url).toBe('https://x.example/arcgis/rest/services/S/FeatureServer/3');
    expect(r.notes.map((n) => n.text).join(' ')).not.toMatch(/credential/);
  });

  it.each(['apikey', 'api_key', 'access_token', 'token', 'key'])('takes a basemap %s out of the tile address and keeps the tile template', (name) => {
    const r = buildWebMap({
      mapTitle: 'M',
      data: { layers: [] },
      ctx: ctx({ title: 'Tiles', tileUrl: `https://t.example/{z}/{x}/{y}.png?${name}=SECRET&v=2`, attribution: null }),
    });
    const base = (r.webMap.baseMap as { baseMapLayers: Array<{ templateUrl: string }> }).baseMapLayers[0]!;
    expect(base.templateUrl).toBe('https://t.example/{level}/{col}/{row}.png?v=2');
    expect(JSON.stringify(r.webMap)).not.toContain('SECRET');
    expect(r.notes.map((n) => n.text).join(' ')).toMatch(/credential was taken out of the basemap/);
  });

  it('leaves the basemap out, with a note, when it uses this install\'s own key', () => {
    const r = buildWebMap({
      mapTitle: 'M',
      data: { layers: [] },
      ctx: ctx({ title: 'Keyed', tileUrl: 'https://t.example/{z}/{x}/{y}.png?apikey={key}', attribution: null }),
    });
    const layers = (r.webMap.baseMap as { baseMapLayers: Array<{ layerType: string; url: string }> }).baseMapLayers;
    expect(layers).toHaveLength(1);
    expect(layers[0]!.layerType).toBe('ArcGISTiledMapServiceLayer');
    expect(layers[0]!.url).toMatch(/^https:\/\/services\.arcgisonline\.com\//);
    expect(r.notes.map((n) => n.text).join(' ')).toMatch(/uses this install's own key/);
  });

  it('says when the map\'s own basemap was replaced by another', () => {
    const r = buildWebMap({
      mapTitle: 'M',
      data: { layers: [] },
      ctx: ctx({ title: 'OpenStreetMap', tileUrl: 'https://t.example/{z}/{x}/{y}.png', attribution: null, fallback: true }),
    });
    expect(r.notes.map((n) => n.text).join(' ')).toMatch(/not one of this organization's basemaps, so "OpenStreetMap" is used/);
  });

  it('puts the camera in web mercator metres as an extent at the scale for the zoom', () => {
    type Ext = { xmin: number; ymin: number; xmax: number; ymax: number; spatialReference: { wkid: number } };
    const ext = (m: Record<string, unknown>) => (m.initialState as { viewpoint: { targetGeometry: Ext } }).viewpoint.targetGeometry;
    const r = buildWebMap({ mapTitle: 'M', data: { center: [0, 0], zoom: 4, layers: [] }, ctx: ctx(null) });
    const g = ext(r.webMap);
    expect((g.xmin + g.xmax) / 2).toBeCloseTo(0, 6);
    expect((g.ymin + g.ymax) / 2).toBeCloseTo(0, 6);
    expect(g.spatialReference.wkid).toBe(102100);
    expect((g.xmax - g.xmin) / 1000).toBeCloseTo((zoomToScale(4) * 0.0254) / 96, 6);
    expect(g.xmax).toBeGreaterThan(g.xmin);
    expect(g.ymax).toBeGreaterThan(g.ymin);
    const east = buildWebMap({ mapTitle: 'M', data: { center: [180, 0], zoom: 1, layers: [] }, ctx: ctx(null) });
    const e = ext(east.webMap);
    expect(e.xmax).toBeLessThanOrEqual(20037508.34);
    expect(e.xmin).toBeLessThan(e.xmax);
  });

  it('keeps the start view finite and on the world', () => {
    type Ext = { xmin: number; ymin: number; xmax: number; ymax: number };
    const ext = (m: Record<string, unknown>) => (m.initialState as { viewpoint: { targetGeometry: Ext } }).viewpoint.targetGeometry;
    const wrapped = ext(buildWebMap({ mapTitle: 'M', data: { center: [190, 0], zoom: 6, layers: [] }, ctx: ctx(null) }).webMap);
    expect(wrapped.xmax).toBeLessThan(0);
    expect(wrapped.xmin).toBeGreaterThanOrEqual(-20037508.34);
    const world = ext(buildWebMap({ mapTitle: 'M', data: { center: [0, 0], zoom: 0, layers: [] }, ctx: ctx(null) }).webMap);
    expect(world.xmin).toBe(-20037508.34);
    expect(world.ymax).toBe(20037508.34);
    expect(buildWebMap({ mapTitle: 'M', data: { center: [NaN, 0], zoom: 3, layers: [] }, ctx: ctx(null) }).webMap.initialState).toBeUndefined();
    const badZoom = ext(buildWebMap({ mapTitle: 'M', data: { center: [0, 0], zoom: Infinity, layers: [] }, ctx: ctx(null) }).webMap);
    expect(Number.isFinite(badZoom.xmin)).toBe(true);
  });
});

describe('a layer sent before its field names were kept', () => {
  it('keeps no popup list, drops filter and colours, and says to send it again once', () => {
    const sent: SentLayer = { url: 'https://s.example/F/0', itemId: 'svc1', fields: [] };
    const r = buildWebMap({
      mapTitle: 'M',
      data: {
        layers: [
          {
            id: 'a',
            title: 'Old',
            source: { kind: 'data-layer', itemId: 'i1', layerKey: 'main' },
            popup: { enabled: true, mode: 'all', fields: [], titleTemplate: '' },
            renderer: { kind: 'unique-values', field: 'x', categories: [{ value: 'a', color: '#f00' }] },
            filter: { clauses: [{ field: 'x', op: '==', value: 'a' }] },
          },
        ],
      },
      ctx: { sent: () => sent, titleOf: () => 'Old', basemap: null },
    });
    const layer = (r.webMap.operationalLayers as Array<Record<string, any>>)[0]!;
    expect(layer.popupInfo).toBeUndefined();
    expect(layer.layerDefinition.definitionExpression).toBeUndefined();
    expect(layer.layerDefinition.drawingInfo.renderer.type).toBe('simple');
    expect(r.notes.filter((n) => /sent before its field names were kept/.test(n.text))).toHaveLength(1);
  });
});

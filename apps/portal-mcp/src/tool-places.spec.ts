// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { callTool } from './registry.js';
import { ALL_TOOLS } from './tools.js';
import { envelopeJson, makeContext, textOf } from './test-helpers.js';

const ID = '11111111-1111-4111-8111-111111111111';
const MAP = '44444444-4444-4444-8444-444444444444';
const GEO = '55555555-5555-4555-8555-555555555555';
const GEO2 = '66666666-6666-4666-8666-666666666666';
const WEB = { webBaseUrl: 'https://gis.example' };
const WRITES = { env: { GRATIS_MCP_ALLOW_WRITES: '1' } };

const run = (ctx: Parameters<typeof callTool>[1], name: string, args: unknown) =>
  callTool(ALL_TOOLS, ctx, name, args);
type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('geocode', () => {
  it('uses the first geocoder when none is named and lists the others', async () => {
    const { ctx, calls } = makeContext(
      {
        'GET /api/items?type=geocoding_service': { body: [{ id: GEO, title: 'City' }, { id: GEO2, title: 'County' }] },
        [`GET /api/geocode/${GEO}`]: { body: { candidates: [{ label: '1 Main St', lon: -80, lat: 38 }] } },
      },
      WEB,
    );
    const r = await run(ctx, 'geocode', { text: '1 Main St', bbox: [-81, 37, -79, 39] });
    assert.equal(r.isError, undefined, textOf(r));
    const out = envelopeJson(r) as J;
    assert.equal(out.geocoder.itemId, GEO);
    assert.deepEqual(out.otherGeocoders, [{ id: GEO2, title: 'County' }]);
    assert.equal(out.candidates[0].label, '1 Main St');
    const url = new URL(`http://x${calls[1]!.path}`);
    assert.equal(url.searchParams.get('text'), '1 Main St');
    assert.equal(url.searchParams.get('bbox'), '-81,37,-79,39');
    assert.equal(url.searchParams.get('limit'), '5');
  });

  it('goes straight to a named geocoder', async () => {
    const { ctx, calls } = makeContext({ [`GET /api/geocode/${GEO}`]: { body: { candidates: [] } } }, WEB);
    const r = await run(ctx, 'geocode', { text: 'x', geocoderItemId: GEO, limit: 2 });
    assert.equal(r.isError, undefined, textOf(r));
    assert.equal(calls.length >= 1, true);
    assert.ok(calls[0]!.path.startsWith(`/api/geocode/${GEO}?`));
  });

  it('says so when there is no geocoder', async () => {
    const { ctx } = makeContext({ 'GET /api/items?type=geocoding_service': { body: [] } });
    const r = await run(ctx, 'geocode', { text: 'x' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /no geocoder/);
  });
});

describe('isochrone', () => {
  it('posts the point, mode and minutes and returns the rings', async () => {
    const ring = { minutes: 10, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } };
    const { ctx, calls } = makeContext({ 'POST /api/routing/isochrone': { body: { rings: [ring], cached: false } } });
    const r = await run(ctx, 'isochrone', { lon: -80, lat: 38, mode: 'auto', minutes: [10] });
    assert.equal(r.isError, undefined, textOf(r));
    assert.deepEqual(calls[0]!.body, { lon: -80, lat: 38, mode: 'auto', minutes: [10] });
    assert.equal((envelopeJson(r) as J).rings[0].minutes, 10);
  });

  it('refuses more than four times or over an hour before calling the portal', async () => {
    const { ctx, calls } = makeContext({});
    assert.equal((await run(ctx, 'isochrone', { lon: 0, lat: 0, mode: 'auto', minutes: [1, 2, 3, 4, 5] })).isError, true);
    assert.equal((await run(ctx, 'isochrone', { lon: 0, lat: 0, mode: 'auto', minutes: [90] })).isError, true);
    assert.equal(calls.length, 0);
  });

  it('passes the portal\'s reason through when it refuses', async () => {
    const { ctx } = makeContext({
      'POST /api/routing/isochrone': { status: 503, body: { message: 'Travel time is not set up on this portal.' } },
    });
    const r = await run(ctx, 'isochrone', { lon: 0, lat: 0, mode: 'auto', minutes: [5] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /not set up/);
  });
});

describe('whats_here', () => {
  const map = {
    id: MAP,
    type: 'map',
    title: 'Site screen',
    data: {
      layers: [
        { id: 'a', title: 'Wetlands', source: { kind: 'data-layer', itemId: ID, layerKey: 'wet' } },
        { id: 'b', title: 'Wetlands again', source: { kind: 'data-layer', itemId: ID, layerKey: 'wet' } },
        { id: 'c', title: 'Roads', source: { kind: 'data-layer', itemId: GEO, layerKey: 'roads' } },
        { id: 'd', title: 'Imagery', source: { kind: 'geojson-url', url: 'https://x/y.json' } },
      ],
    },
  };
  const aggPath = (item: string, key: string) => `GET /api/items/${item}/layers/${key}/aggregate?`;
  const routes = {
    [`GET /api/items/${MAP}`]: { body: map },
    'POST /api/areas-of-interest': { body: { id: 'a'.repeat(32), geometry: {}, squareMeters: 3_000_000, bbox: [0, 0, 1, 1] } },
    [aggPath(ID, 'wet')]: { body: { groups: [{ key: {}, values: { count: 7 } }], truncated: false } },
    [aggPath(GEO, 'roads')]: { status: 404, body: { message: 'No such layer.' } },
  };

  it('registers a point area, summarises the map\'s data layers once each and reports per layer', async () => {
    const { ctx, calls } = makeContext(routes, WEB);
    const r = await run(ctx, 'whats_here', {
      mapItemId: MAP,
      area: { kind: 'point', lon: -80, lat: 38, distanceMeters: 1609 },
    });
    assert.equal(r.isError, undefined, textOf(r));
    const reg = calls.find((c) => c.path === '/api/areas-of-interest')!;
    assert.deepEqual(reg.body, {
      geometry: { type: 'Point', coordinates: [-80, 38] },
      distanceMeters: 1609,
    });
    assert.equal(calls.some((c) => c.path.includes('/whats-here/')), false, 'public batch route is not used');
    const reads = calls.filter((c) => c.path.includes('/aggregate?'));
    assert.equal(reads.length, 2);
    for (const c of reads) {
      const q = new URL(`http://x${c.path}`).searchParams;
      assert.equal(q.get('area'), 'a'.repeat(32));
      assert.deepEqual(q.getAll('agg'), ['count']);
    }
    const out = envelopeJson(r) as J;
    assert.equal(out.map.layersInMap, 2);
    assert.equal(out.area.squareMeters, 3_000_000);
    assert.deepEqual(out.layers[0], { itemId: ID, layerKey: 'wet', title: 'Wetlands', ok: true, values: { count: 7 } });
    assert.equal(out.layers[1].ok, false);
    assert.equal(out.layers[1].error, 'No such layer.');
  });

  it('draws the drive-time area first and registers its ring', async () => {
    const poly = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
    const { ctx, calls } = makeContext(
      { ...routes, 'POST /api/routing/isochrone': { body: { rings: [{ minutes: 10, geometry: poly }] } } },
      WEB,
    );
    const r = await run(ctx, 'whats_here', {
      layers: [{ itemId: ID, layerKey: 'wet' }],
      aggregates: [{ op: 'count' }, { op: 'sum', field: 'acres' }],
      area: { kind: 'drive_time', lon: -80, lat: 38, mode: 'auto', minutes: 10 },
    });
    assert.equal(r.isError, undefined, textOf(r));
    assert.deepEqual(calls.find((c) => c.path === '/api/areas-of-interest')!.body, { geometry: poly, distanceMeters: 0 });
    const read = calls.find((c) => c.path.includes('/aggregate?'))!;
    assert.deepEqual(new URL(`http://x${read.path}`).searchParams.getAll('agg'), ['count', 'sum:acres']);
    assert.equal((envelopeJson(r) as J).area.kind, 'drive_time');
  });

  it('needs exactly one of mapItemId and layers, and a real area for a bare point shape', async () => {
    const { ctx, calls } = makeContext(routes);
    const area = { kind: 'point', lon: 0, lat: 0, distanceMeters: 10 };
    assert.equal((await run(ctx, 'whats_here', { area })).isError, true);
    assert.equal((await run(ctx, 'whats_here', { area, mapItemId: MAP, layers: [{ itemId: ID, layerKey: 'x' }] })).isError, true);
    const bare = await run(ctx, 'whats_here', {
      layers: [{ itemId: ID, layerKey: 'x' }],
      area: { kind: 'geometry', geometry: { type: 'Point', coordinates: [0, 0] } },
    });
    assert.equal(bare.isError, true);
    assert.match(textOf(bare), /distanceMeters/);
    assert.equal(calls.length, 0);
  });

  it('reads at most four layers at once', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ itemId: ID, layerKey: `l${i}` }));
    let active = 0;
    let peak = 0;
    const { ctx } = makeContext({
      'POST /api/areas-of-interest': routes['POST /api/areas-of-interest']!,
      [`GET /api/items/${ID}/layers/`]: () => ({ body: { groups: [{ key: {}, values: { count: 1 } }] } }),
    });
    const base = ctx.portal.get;
    ctx.portal.get = async (path: string) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await base(path);
      } finally {
        active -= 1;
      }
    };
    const r = await run(ctx, 'whats_here', { layers: many, area: { kind: 'point', lon: 0, lat: 0, distanceMeters: 5 } });
    assert.equal(r.isError, undefined, textOf(r));
    assert.equal((envelopeJson(r) as J).layers.length, 10);
    assert.ok(peak <= 4, `peak ${peak}`);
  });

  it('refuses an item that is not a map', async () => {
    const { ctx } = makeContext({ [`GET /api/items/${MAP}`]: { body: { id: MAP, type: 'data_layer' } } });
    const r = await run(ctx, 'whats_here', { mapItemId: MAP, area: { kind: 'point', lon: 0, lat: 0, distanceMeters: 5 } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /not a map/);
  });
});

describe('list_tools_for_layer', () => {
  const layer = { id: 'parcels', label: 'Parcels', geometryType: 'polygon', fields: [] };
  const T1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const T2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const T3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const T4 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const tool = (id: string, title: string, parameters: unknown[]) => ({
    id,
    type: 'tool',
    title,
    description: `${title} tool`,
    data: { action: { kind: 'recipe', parameters, output: { kind: 'selection', targetParameterRef: 'layer' } } },
  });
  it('keeps tools that take a compatible layer or are built for this one, and drops the rest', async () => {
    const { ctx } = makeContext(
      {
        [`GET /api/items/${ID}`]: { body: { id: ID, type: 'data_layer', data: { version: 3, layers: [layer] } } },
        'GET /api/items?type=tool': {
          body: [{ id: T1 }, { id: T2 }, { id: T3 }, { id: T4 }],
          headers: { 'x-total-count': '4' },
        },
        [`GET /api/items/${T1}`]: {
          body: tool(T1, 'Select inside', [
            { kind: 'feature-source', name: 'layer', label: 'Layer', required: true, geometryType: 'polygon', binding: { mode: 'runtime-host' } },
            { kind: 'distance', name: 'd', label: 'Distance', binding: { mode: 'hardcoded' } },
          ]),
        },
        [`GET /api/items/${T2}`]: {
          body: tool(T2, 'Points only', [
            { kind: 'feature-source', name: 'layer', label: 'Layer', geometryType: 'point', binding: { mode: 'runtime-host' } },
          ]),
        },
        [`GET /api/items/${T3}`]: {
          body: tool(T3, 'This layer only', [
            { kind: 'feature-source', name: 'layer', label: 'Parcels', binding: { mode: 'hardcoded', value: { kind: 'data_layer', itemId: ID, layerKey: 'parcels' } } },
          ]),
        },
        [`GET /api/items/${T4}`]: { body: tool(T4, 'Clicked point', [{ kind: 'point', name: 'p', label: 'Point', binding: { mode: 'runtime-pick' } }]) },
      },
      WEB,
    );
    const r = await run(ctx, 'list_tools_for_layer', { itemId: ID });
    assert.equal(r.isError, undefined, textOf(r));
    const out = envelopeJson(r) as J;
    assert.deepEqual(out.tools.map((t: J) => t.title).sort(), ['Select inside', 'This layer only']);
    const sel = out.tools.find((t: J) => t.title === 'Select inside');
    assert.equal(sel.parameters.length, 1, 'hardcoded parameters are not asked of the caller');
    assert.equal(sel.parameters[0].name, 'layer');
    assert.equal(out.note, undefined);
  });

  it('says when it checked only part of the tools', async () => {
    const { ctx } = makeContext({
      [`GET /api/items/${ID}`]: { body: { id: ID, type: 'data_layer', data: { version: 3, layers: [layer] } } },
      'GET /api/items?type=tool': { body: [], headers: { 'x-total-count': '200' } },
    });
    const out = envelopeJson(await run(ctx, 'list_tools_for_layer', { itemId: ID })) as J;
    assert.match(out.note, /first 0 of 200/);
  });
});

describe('save_osm_query_as_layer', () => {
  const query = { bbox: [-80.1, 38, -80, 38.1], presetIds: ['amenity_cafe'], limit: 200 };
  it('is hidden and refused unless writes are on', async () => {
    const { ctx, calls } = makeContext({});
    const r = await run(ctx, 'save_osm_query_as_layer', { title: 'Cafes', query });
    assert.equal(r.isError, true);
    assert.equal(calls.length, 0);
  });

  it('sends the query, not features, and returns the new layer with a link', async () => {
    const { ctx, calls } = makeContext(
      { 'POST /api/osm/save-as-data-layer': { body: { itemId: ID, layerId: 'l1', inserted: 31, truncated: false } } },
      { ...WEB, ...WRITES },
    );
    const r = await run(ctx, 'save_osm_query_as_layer', { title: 'Cafes', description: 'Near work', query });
    assert.equal(r.isError, undefined, textOf(r));
    assert.deepEqual(calls[0]!.body, { title: 'Cafes', description: 'Near work', query });
    const out = envelopeJson(r) as J;
    assert.equal(out.inserted, 31);
    assert.equal(out.url, `https://gis.example/items/${ID}`);
  });

  it('rejects an oversized area before calling the portal', async () => {
    const { ctx, calls } = makeContext({}, WRITES);
    const r = await run(ctx, 'save_osm_query_as_layer', {
      title: 'Big',
      query: { bbox: [-81, 37, -79, 39], presetIds: ['amenity_cafe'] },
    });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /square degrees/);
    assert.equal(calls.length, 0);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { callTool } from './registry.js';
import { ALL_TOOLS } from './tools.js';
import { envelopeJson, makeContext, textOf } from './test-helpers.js';

const ID = '11111111-1111-4111-8111-111111111111';
const PICK = '22222222-2222-4222-8222-222222222222';
const FID = '33333333-3333-4333-8333-333333333333';
const MAP = '44444444-4444-4444-8444-444444444444';
const LAYER_PATH = `/api/items/${ID}/layers/parcels`;
const WEB = { webBaseUrl: 'https://gis.example' };

const parcels = {
  id: 'parcels',
  label: 'Parcels',
  name: 'parcels',
  geometryType: 'polygon',
  editingEnabled: true,
  attachmentsEnabled: false,
  bbox: [-80, 38, -79, 39],
  featureCount: 9000,
  fields: [
    { name: 'owner', type: 'string', label: 'Owner', nullable: true },
    { name: 'acres', type: 'number', label: 'Acres', nullable: true, storage: { numberKind: 'decimal' } },
    { name: 'zone', type: 'string', label: 'Zone', nullable: false, domain: { type: 'coded-value', values: [{ code: 'R', label: 'Residential' }] } },
    { name: 'use', type: 'string', label: 'Use', nullable: true, domain: { type: 'coded-value-ref', pickListItemId: PICK } },
  ],
};
const item = (layers: unknown[] = [parcels]) => ({
  id: ID,
  type: 'data_layer',
  title: 'Parcels item',
  data: { version: 3, layers },
});
const itemRoute = { [`GET /api/items/${ID}`]: { body: item() } };

const params = (path: string) => new URL(`http://x${path}`).searchParams;
const run = (ctx: Parameters<typeof callTool>[1], name: string, args: unknown) =>
  callTool(ALL_TOOLS, ctx, name, args);

describe('describe_layer', () => {
  it('lists fields with types, pick lists, a live count and a portal link', async () => {
    const { ctx, calls } = makeContext(
      {
        ...itemRoute,
        [`GET ${LAYER_PATH}/aggregate?agg=count`]: {
          body: { groups: [{ key: {}, values: { count: 8123 } }], truncated: false },
        },
        [`GET /api/items/${PICK}`]: {
          body: { id: PICK, type: 'pick_list', data: { entries: [{ code: 'a', label: 'Apartments' }] } },
        },
      },
      WEB,
    );
    const r = await run(ctx, 'describe_layer', { itemId: ID });
    assert.equal(r.isError, undefined, textOf(r));
    const out = envelopeJson(r) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    assert.equal(out.layerKey, 'parcels');
    assert.equal(out.featureCount, 8123);
    assert.equal(out.url, `https://gis.example/items/${ID}`);
    assert.equal(out.geometryType, 'polygon');
    const byName = Object.fromEntries(out.fields.map((f: { name: string }) => [f.name, f]));
    assert.equal(byName.zone.required, true);
    assert.deepEqual(byName.zone.pickList.values, [{ code: 'R', label: 'Residential' }]);
    assert.deepEqual(byName.use.pickList.values, [{ code: 'a', label: 'Apartments' }]);
    assert.ok(calls.some((c) => c.path === `/api/items/${PICK}`));
  });

  it('falls back to the stored count when the live count fails', async () => {
    const { ctx } = makeContext(itemRoute);
    const out = envelopeJson(await run(ctx, 'describe_layer', { itemId: ID })) as Record<string, unknown>;
    assert.equal(out.featureCount, 9000);
    assert.match(String(out.featureCountNote), /Stored count/);
  });

  it('asks for layerKey when the item has several layers, naming them', async () => {
    const two = [parcels, { ...parcels, id: 'zones', label: 'Zones' }];
    const { ctx } = makeContext({ [`GET /api/items/${ID}`]: { body: item(two) } });
    const r = await run(ctx, 'describe_layer', { itemId: ID });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /layerKey is required.*parcels \(Parcels\), zones \(Zones\)/);
  });

  it('says which layers exist when the key is wrong, and points a map at describe_map', async () => {
    const { ctx } = makeContext({
      ...itemRoute,
      [`GET /api/items/${MAP}`]: { body: { id: MAP, type: 'map', data: {} } },
    });
    const bad = await run(ctx, 'describe_layer', { itemId: ID, layerKey: 'nope' });
    assert.match(textOf(bad), /no layer "nope"\. Its layers are: parcels/);
    const map = await run(ctx, 'describe_layer', { itemId: MAP });
    assert.match(textOf(map), /describe_map/);
  });
});

describe('query_features', () => {
  const page = (n: number, truncated = false) => ({
    body: {
      features: Array.from({ length: n }, (_, i) => ({
        id: `f${i}`,
        properties: { owner: `O${i}`, acres: i, _global_id: `f${i}`, _created_by: 'u', _edited_at: 't' },
      })),
      count: n,
      truncated,
    },
  });

  it('sends the filter, sort, fields, geometry mode and limit to features-page', async () => {
    const { ctx, calls } = makeContext({ ...itemRoute, [`GET ${LAYER_PATH}/features-page`]: page(2) }, WEB);
    const r = await run(ctx, 'query_features', {
      itemId: ID,
      where: { clauses: [{ field: 'acres', op: '>', value: 5 }, { field: 'owner', op: 'is-null' }] },
      sort: 'acres',
      dir: 'desc',
      fields: ['owner', 'acres'],
      geometry: 'centroid',
      limit: 10,
      bbox: [-80, 38, -79, 39],
      at: '2026-03-01T00:00:00Z',
    });
    assert.equal(r.isError, undefined, textOf(r));
    const q = params(calls[1]!.path);
    assert.deepEqual(JSON.parse(q.get('where')!), {
      combinator: 'all',
      clauses: [
        { field: 'acres', op: '>', value: '5' },
        { field: 'owner', op: 'is-null', value: '' },
      ],
    });
    assert.equal(q.get('sort'), 'acres');
    assert.equal(q.get('dir'), 'desc');
    assert.equal(q.get('fields'), 'owner,acres');
    assert.equal(q.get('geometry'), 'centroid');
    assert.equal(q.get('limit'), '10');
    assert.equal(q.get('bbox'), '-80,38,-79,39');
    assert.equal(q.get('at'), '2026-03-01T00:00:00Z');
  });

  it('defaults to 50 rows, no geometry, and drops audit columns', async () => {
    const { ctx, calls } = makeContext({ ...itemRoute, [`GET ${LAYER_PATH}/features-page`]: page(3) }, WEB);
    const out = envelopeJson(await run(ctx, 'query_features', { itemId: ID })) as {
      features: Array<{ properties: Record<string, unknown> }>;
      count: number;
      truncated: boolean;
      url: string;
    };
    const q = params(calls[1]!.path);
    assert.equal(q.get('limit'), '50');
    assert.equal(q.has('geometry'), false);
    assert.equal(out.count, 3);
    assert.equal(out.truncated, false);
    assert.equal(out.url, `https://gis.example/items/${ID}`);
    assert.deepEqual(Object.keys(out.features[0]!.properties).sort(), ['_global_id', 'acres', 'owner']);
  });

  it('adds the real total when the page was truncated', async () => {
    const { ctx, calls } = makeContext({
      ...itemRoute,
      [`GET ${LAYER_PATH}/features-page`]: page(5, true),
      [`GET ${LAYER_PATH}/aggregate`]: { body: { groups: [{ key: {}, values: { count: 812 } }], truncated: false } },
    });
    const out = envelopeJson(
      await run(ctx, 'query_features', {
        itemId: ID,
        limit: 5,
        where: { clauses: [{ field: 'zone', op: '==', value: 'R' }] },
      }),
    ) as { truncated: boolean; totalMatching: number };
    assert.equal(out.truncated, true);
    assert.equal(out.totalMatching, 812);
    const agg = params(calls[2]!.path);
    assert.equal(agg.get('agg'), 'count');
    assert.ok(agg.get('where'));
  });

  it('names the real fields for a wrong filter field, sort or fields entry, without querying', async () => {
    const { ctx, calls } = makeContext(itemRoute);
    for (const args of [
      { where: { clauses: [{ field: 'acre', op: '>', value: 1 }] } },
      { sort: 'acre' },
      { fields: ['acre'] },
    ]) {
      const r = await run(ctx, 'query_features', { itemId: ID, ...args });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /"acre" is not a field on layer "parcels"\. Fields: owner, acres, zone, use/);
    }
    assert.equal(calls.filter((c) => c.path.includes('features-page')).length, 0);
  });

  it('requires a value for a comparison and rejects a bad date', async () => {
    const { ctx } = makeContext(itemRoute);
    const noValue = await run(ctx, 'query_features', {
      itemId: ID,
      where: { clauses: [{ field: 'acres', op: '>' }] },
    });
    assert.match(textOf(noValue), /value is required/);
    const badAt = await run(ctx, 'query_features', { itemId: ID, at: 'last march' });
    assert.match(textOf(badAt), /RFC 3339/);
  });

  it('still allows sorting by a built-in column', async () => {
    const { ctx } = makeContext({ ...itemRoute, [`GET ${LAYER_PATH}/features-page`]: page(1) });
    const r = await run(ctx, 'query_features', { itemId: ID, sort: '_edited_at', dir: 'desc' });
    assert.equal(r.isError, undefined);
  });
});

describe('query_features size and sort limits', () => {
  it('cuts the rows to a size budget and says so', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: `f${i}`,
      properties: { owner: 'x'.repeat(5000) },
    }));
    const { ctx } = makeContext({
      ...itemRoute,
      [`GET ${LAYER_PATH}/features-page`]: { body: { features: rows, count: 40, truncated: false } },
    });
    const out = envelopeJson(await run(ctx, 'query_features', { itemId: ID })) as {
      count: number;
      truncated: boolean;
      note: string;
    };
    assert.ok(out.count < 40 && out.count >= 1);
    assert.equal(out.truncated, true);
    assert.match(out.note, /cut to \d+ rows/);
  });

  it('lowers the row limit when whole geometries are asked for, and keeps both notes', async () => {
    const { ctx, calls } = makeContext({
      ...itemRoute,
      [`GET ${LAYER_PATH}/features-page`]: { body: { features: [], count: 0, truncated: true } },
      [`GET ${LAYER_PATH}/aggregate`]: { status: 500 },
    });
    const out = envelopeJson(
      await run(ctx, 'query_features', { itemId: ID, geometry: 'full', limit: 500 }),
    ) as { note: string };
    assert.equal(params(calls[1]!.path).get('limit'), '100');
    assert.match(out.note, /lowered to 100/);
    assert.match(out.note, /More rows match/);
  });

  it('refuses to sort by a column the route would ignore', async () => {
    const { ctx } = makeContext(itemRoute);
    const r = await run(ctx, 'query_features', { itemId: ID, sort: '_created_by' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /"_created_by" is not a field/);
  });
});

describe('aggregate_features', () => {
  const result = { body: { groups: [{ key: { zone: 'R' }, values: { count: 4, 'sum:acres': 12.5 } }], truncated: false } };

  it('builds one agg per aggregate and passes groupBy, where and limit', async () => {
    const { ctx, calls } = makeContext({ ...itemRoute, [`GET ${LAYER_PATH}/aggregate`]: result }, WEB);
    const r = await run(ctx, 'aggregate_features', {
      itemId: ID,
      aggregates: [{ op: 'count' }, { op: 'sum', field: 'acres' }, { op: 'wavg', field: 'acres', weight: 'acres' }],
      groupBy: ['zone'],
      where: { combinator: 'any', clauses: [{ field: 'owner', op: 'contains', value: 'smith' }] },
      limit: 20,
    });
    assert.equal(r.isError, undefined, textOf(r));
    const q = params(calls[1]!.path);
    assert.deepEqual(q.getAll('agg'), ['count', 'sum:acres', 'wavg:acres:acres']);
    assert.equal(q.get('groupBy'), 'zone');
    assert.equal(q.get('limit'), '20');
    assert.equal(JSON.parse(q.get('where')!).combinator, 'any');
    const out = envelopeJson(r) as { groups: unknown[]; url: string };
    assert.equal(out.groups.length, 1);
    assert.equal(out.url, `https://gis.example/items/${ID}`);
  });

  it('sends a histogram bin', async () => {
    const { ctx, calls } = makeContext({ ...itemRoute, [`GET ${LAYER_PATH}/aggregate`]: result });
    await run(ctx, 'aggregate_features', {
      itemId: ID,
      aggregates: [{ op: 'count' }],
      bin: { field: 'acres', mode: 'edges', edges: [1, 5, 10] },
    });
    assert.deepEqual(JSON.parse(params(calls[1]!.path).get('bin')!), { field: 'acres', mode: 'edges', edges: [1, 5, 10] });
  });

  it('refuses a malformed aggregate before calling the portal', async () => {
    const { ctx, calls } = makeContext(itemRoute);
    const a = await run(ctx, 'aggregate_features', { itemId: ID, aggregates: [{ op: 'sum' }] });
    assert.match(textOf(a), /sum needs a field/);
    const b = await run(ctx, 'aggregate_features', { itemId: ID, aggregates: [{ op: 'count', field: 'acres' }] });
    assert.match(textOf(b), /count takes no field/);
    const c = await run(ctx, 'aggregate_features', { itemId: ID, aggregates: [{ op: 'sum', field: 'acre' }] });
    assert.match(textOf(c), /"acre" is not a field/);
    assert.equal(calls.filter((x) => x.path.includes('/aggregate')).length, 0);
  });
});

describe('find_features', () => {
  it('searches the whole layer and returns points', async () => {
    const { ctx, calls } = makeContext({
      ...itemRoute,
      [`GET ${LAYER_PATH}/features-search`]: {
        body: { results: [{ id: FID, properties: { owner: 'Smith' }, point: [-80, 39], bbox: null }], truncated: false },
      },
    });
    const out = envelopeJson(
      await run(ctx, 'find_features', { itemId: ID, text: 'Smith', fields: ['owner'] }),
    ) as { count: number; results: Array<{ point: number[] }> };
    const q = params(calls[1]!.path);
    assert.equal(q.get('q'), 'Smith');
    assert.equal(q.get('fields'), 'owner');
    assert.equal(q.get('limit'), '10');
    assert.deepEqual(out.results[0]!.point, [-80, 39]);
  });
});

describe('get_feature', () => {
  const row = (geometry: unknown) => ({
    body: { features: [{ id: FID, geometry, properties: { owner: 'Smith', _global_id: FID } }], count: 1, truncated: false },
  });

  it('reads one feature by id with full geometry, and its related records on request', async () => {
    const { ctx, calls } = makeContext({
      ...itemRoute,
      [`GET ${LAYER_PATH}/features-page`]: row({ type: 'Point', coordinates: [1, 2] }),
      [`GET ${LAYER_PATH}/features/${FID}/related`]: { body: { parentId: FID, related: [{ layerId: 'v', count: 2 }] } },
    });
    const out = envelopeJson(
      await run(ctx, 'get_feature', { itemId: ID, featureId: FID, includeRelated: true }),
    ) as { feature: { geometry: unknown }; related: { related: unknown[] } };
    const q = params(calls[1]!.path);
    assert.equal(q.get('entityIds'), FID);
    assert.equal(q.get('geometry'), 'full');
    assert.equal(out.related.related.length, 1);
    assert.deepEqual(out.feature.geometry, { type: 'Point', coordinates: [1, 2] });
  });

  it('falls back to the bounding box when the geometry is huge', async () => {
    const huge = { type: 'Polygon', coordinates: [Array.from({ length: 4000 }, (_, i) => [i / 1000, i / 1000])] };
    const { ctx, calls } = makeContext({
      ...itemRoute,
      [`GET ${LAYER_PATH}/features-page`]: (c) =>
        c.path.includes('geometry=bbox') ? row({ type: 'Polygon', coordinates: [] }) : row(huge),
    });
    const out = envelopeJson(await run(ctx, 'get_feature', { itemId: ID, featureId: FID })) as {
      geometryNote: string;
    };
    assert.match(out.geometryNote, /bounding box/);
    assert.equal(calls.filter((c) => c.path.includes('features-page')).length, 2);
  });

  it('does not downgrade a geometry that was asked for explicitly', async () => {
    const huge = { type: 'Polygon', coordinates: [Array.from({ length: 4000 }, (_, i) => [i / 1000, i / 1000])] };
    const { ctx, calls } = makeContext({ ...itemRoute, [`GET ${LAYER_PATH}/features-page`]: row(huge) });
    const out = envelopeJson(
      await run(ctx, 'get_feature', { itemId: ID, featureId: FID, geometry: 'full' }),
    ) as { geometryNote?: string };
    assert.equal(out.geometryNote, undefined);
    assert.equal(calls.filter((c) => c.path.includes('features-page')).length, 1);
  });

  it('explains a feature that is not there', async () => {
    const { ctx } = makeContext({
      ...itemRoute,
      [`GET ${LAYER_PATH}/features-page`]: { body: { features: [], count: 0, truncated: false } },
    });
    const r = await run(ctx, 'get_feature', { itemId: ID, featureId: FID });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /No feature .* may not exist/);
  });
});

describe('describe_map', () => {
  it('summarises layers, their source items, filters and the basemap', async () => {
    const map = {
      id: MAP,
      type: 'map',
      title: 'Zoning map',
      access: 'org',
      data: {
        basemap: PICK,
        center: [-80, 39],
        zoom: 9,
        layers: [
          {
            id: 'l1',
            title: 'Parcels',
            visible: true,
            opacity: 1,
            source: { kind: 'data-layer', itemId: ID, layerKey: 'parcels' },
            filter: { combinator: 'all', clauses: [{ field: 'zone', op: '==', value: 'R' }] },
            style: { huge: 'x'.repeat(5000) },
          },
          { id: 'l2', title: 'Inline', visible: false, source: { kind: 'geojson-inline', geojson: { big: 'y'.repeat(5000) } } },
        ],
      },
    };
    const { ctx } = makeContext(
      {
        [`GET /api/items/${MAP}`]: { body: map },
        [`GET /api/items/${ID}`]: { body: item() },
        [`GET /api/items/${PICK}`]: { body: { id: PICK, type: 'basemap', title: 'OSM' } },
      },
      WEB,
    );
    const r = await run(ctx, 'describe_map', { itemId: MAP });
    assert.equal(r.isError, undefined, textOf(r));
    const out = envelopeJson(r) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    assert.equal(out.url, `https://gis.example/items/${MAP}`);
    assert.equal(out.basemap.title, 'OSM');
    assert.equal(out.layers[0].sourceTitle, 'Parcels item');
    assert.equal(out.layers[0].source.layerKey, 'parcels');
    assert.equal(out.layers[0].filter.clauses[0].field, 'zone');
    assert.equal(out.layers[1].source.kind, 'geojson-inline');
    assert.ok(textOf(r).length < 3000, 'styles and inline data are left out');
  });

  it('strips credentials from source URLs', async () => {
    const map = {
      id: MAP,
      type: 'map',
      data: {
        layers: [
          { id: 'a', source: { kind: 'arcgis-rest', url: 'https://u:p@svc.example/rest?token=SECRET&f=json&apiKey=K2', layerId: 0 } },
          { id: 'b', source: { kind: 'geojson-url', url: 'https://x.example/d.json?sig=S3&page=2' } },
        ],
      },
    };
    const { ctx } = makeContext({ [`GET /api/items/${MAP}`]: { body: map } });
    const text = textOf(await run(ctx, 'describe_map', { itemId: MAP }));
    for (const secret of ['SECRET', 'K2', 'S3', 'u:p@']) assert.ok(!text.includes(secret), secret);
    assert.ok(text.includes('f=json') && text.includes('page=2'));
  });

  it('refuses a non-map item', async () => {
    const { ctx } = makeContext(itemRoute);
    const r = await run(ctx, 'describe_map', { itemId: ID });
    assert.match(textOf(r), /not a map\. Use describe_layer/);
  });
});

describe('links in older tools', () => {
  it('list_items and get_item carry a url when the web address is known', async () => {
    const { ctx } = makeContext(
      { 'GET /api/items?': { body: [{ id: ID, title: 'x' }] }, [`GET /api/items/${ID}`]: { body: item() } },
      WEB,
    );
    const list = envelopeJson(await run(ctx, 'list_items', {})) as { items: Array<{ url: string }> };
    assert.equal(list.items[0]!.url, `https://gis.example/items/${ID}`);
    const one = envelopeJson(await run(ctx, 'get_item', { id: ID })) as { url: string };
    assert.equal(one.url, `https://gis.example/items/${ID}`);
  });
});

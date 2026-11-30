// SPDX-License-Identifier: AGPL-3.0-or-later

// Same DNS pin as the import specs: the outbound guard stays in the
// path, but its lookup must not touch live DNS.
jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => ({ address: '151.101.1.1', family: 4 })),
}));

import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';

import type { FeatureRecord } from '@gratis-gis/shared-types';

import type { ExportAttachment, ExportItem, ExportSource } from '../org-export/export-builder.js';
import { AgoTokenError, AgoWriteClient, AgoWriteError, MAX_THROTTLE_RETRIES } from './ago-write-client.js';
import { toEsriGeometry, planLayer, toEsriFeature, newConvertStats, esriFieldName, GRATIS_ID_FIELD } from './esri-convert.js';
import type { ExportAgoMsg } from './export-ago-msg.js';
import { buildCodeAuthorizeUrl, exchangeCode, newPkce, openState, sealState } from './export-oauth.js';
import { planExport, runExport, type ExportSelection, type MapKind, type MapRow, type MapStore } from './export-runner.js';
import { FakeAgo } from './fake-ago.js';
import { selectionHash } from './export-ago.service.js';

const ORG = '11111111-1111-4111-8111-111111111111';

beforeAll(() => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  delete process.env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS;
});

// ------------------------------------------------------------ conversion

describe('esri conversion', () => {
  it('turns polygon rings the way Esri wants: outer clockwise, holes counter-clockwise', () => {
    // GeoJSON: outer counter-clockwise, hole clockwise.
    const g = toEsriGeometry(
      {
        type: 'Polygon',
        coordinates: [
          [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]],
          [[2, 2], [2, 4], [4, 4], [4, 2], [2, 2]],
        ],
      },
      'esriGeometryPolygon',
      () => undefined,
    ) as { rings: number[][][] };
    const area = (r: number[][]) => r.slice(0, -1).reduce((a, p, i) => a + p[0]! * r[i + 1]![1]! - r[i + 1]![0]! * p[1]!, 0) / 2;
    expect(area(g.rings[0]!)).toBeLessThan(0); // clockwise
    expect(area(g.rings[1]!)).toBeGreaterThan(0); // counter-clockwise
  });

  it('closes an open ring, drops Z, and flattens a MultiPolygon', () => {
    const g = toEsriGeometry(
      { type: 'MultiPolygon', coordinates: [[[[0, 0, 5], [1, 0, 5], [1, 1, 5], [0, 1, 5]]], [[[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]]]] },
      'esriGeometryPolygon',
      () => undefined,
    ) as { rings: number[][][] };
    expect(g.rings).toHaveLength(2);
    expect(g.rings[0]!.every((p) => p.length === 2)).toBe(true);
    expect(g.rings[0]![0]).toEqual(g.rings[0]![g.rings[0]!.length - 1]);
  });

  it('reports a geometry that does not match the layer instead of guessing', () => {
    const notes: ExportAgoMsg[] = [];
    expect(toEsriGeometry({ type: 'Polygon', coordinates: [] }, 'esriGeometryPoint', (m) => notes.push(m))).toBeNull();
    expect(notes).toHaveLength(1);
    expect(notes[0]!.code).toBe('convert.notPoint');
  });

  it('maps field types, makes names legal and unique, and says what it changed', () => {
    const plan = planLayer({
      geometryType: 'point',
      fields: [
        { name: 'Site Name', label: 'Site name', type: 'string', nullable: true },
        { name: 'site_name', label: 'Other', type: 'string', nullable: true },
        { name: 'objectid', label: 'Oid', type: 'number', nullable: true },
        { name: 'count', label: 'Count', type: 'number', nullable: true, storage: { numberKind: 'integer' } },
        { name: 'ok', label: 'OK', type: 'boolean', nullable: true },
        { name: 'seen', label: 'Seen', type: 'date', nullable: true },
        { name: 'tags', label: 'Tags', type: 'multi_select', nullable: true },
        {
          name: 'kind',
          label: 'Kind',
          type: 'string',
          nullable: true,
          domain: { type: 'coded-value', values: [{ code: 'a', label: 'Alpha' }] },
        },
      ],
    });
    const byName = Object.fromEntries(plan.fields.map((f) => [f.source, f]));
    expect(byName['Site Name']!.target).toBe('Site_Name');
    expect(byName['site_name']!.target).not.toBe('Site_Name'.toLowerCase());
    expect(byName['objectid']!.target).toBe('objectid_');
    expect(byName['count']!.field.type).toBe('esriFieldTypeInteger');
    expect(byName['ok']!.field.type).toBe('esriFieldTypeSmallInteger');
    expect((byName['ok']!.field.domain as { codedValues: unknown[] }).codedValues).toHaveLength(2);
    expect(byName['seen']!.field.type).toBe('esriFieldTypeDate');
    expect(byName['tags']!.field.type).toBe('esriFieldTypeString');
    expect((byName['kind']!.field.domain as { type: string }).type).toBe('codedValue');
    expect(plan.notes.map((n) => n.text).join(' ')).toMatch(/several choices/);
    expect(plan.notes.some((n) => n.code === 'convert.multiSelect')).toBe(true);
    expect(esriFieldName('1abc', new Set())).toBe('f_1abc');
  });

  it('cuts long text and blanks out-of-range integers, and counts both', () => {
    const plan = planLayer({
      geometryType: null,
      fields: [
        { name: 's', label: 's', type: 'string', nullable: true, storage: { maxLength: 5 } },
        { name: 'n', label: 'n', type: 'number', nullable: true, storage: { numberKind: 'integer' } },
        { name: 'd', label: 'd', type: 'date', nullable: true },
      ],
    });
    const stats = newConvertStats();
    const f = toEsriFeature(
      { type: 'Feature', id: 'f1', geometry: null, properties: { s: 'abcdefgh', n: 5_000_000_000, d: '2026-01-02T00:00:00Z' } } as FeatureRecord,
      plan,
      stats,
    );
    expect(f.attributes.s).toBe('abcde');
    expect(f.attributes.n).toBeNull();
    expect(f.attributes.d).toBe(Date.parse('2026-01-02T00:00:00Z'));
    expect(f.attributes[GRATIS_ID_FIELD]).toBe('f1');
    expect(stats.truncated.get('s')).toBe(1);
    expect(stats.outOfRange.get('n')).toBe(1);
  });
});

// ----------------------------------------------------------------- oauth

describe('sign-in state', () => {
  const payload = (over: Partial<Parameters<typeof sealState>[0]> = {}) => ({
    orgId: ORG,
    userId: 'u1',
    connectionId: 'c1',
    redirectUri: 'https://portal.example/callback',
    verifier: 'verifier-value',
    categories: ['files'],
    expires: Date.now() + 60_000,
    ...over,
  });

  it('opens for the admin it was made for, and only then', () => {
    const state = sealState(payload());
    expect(openState(state, 'u1')?.verifier).toBe('verifier-value');
    expect(openState(state, 'u2')).toBeNull();
  });

  it('refuses an expired, tampered or malformed state', () => {
    expect(openState(sealState(payload({ expires: Date.now() - 1 })), 'u1')).toBeNull();
    const good = sealState(payload());
    expect(openState(`${good.slice(0, -4)}AAAA`, 'u1')).toBeNull();
    expect(openState('nonsense', 'u1')).toBeNull();
  });

  it('does not show the verifier in the state the browser carries', () => {
    expect(sealState(payload())).not.toContain('verifier-value');
  });

  it('asks for a code with a PKCE challenge, not a token', () => {
    const { verifier, challenge } = newPkce();
    expect(challenge).not.toBe(verifier);
    const url = new URL(
      buildCodeAuthorizeUrl({
        sharingRestBase: 'https://acme.maps.arcgis.com/sharing/rest',
        clientId: 'cid',
        redirectUri: 'https://portal.example/callback',
        state: 's',
        challenge,
        expirationMinutes: 120,
      }),
    );
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(challenge);
    expect(url.searchParams.get('client_id')).toBe('cid');
  });
});

// ----------------------------------------------------------- write client

describe('AgoWriteClient', () => {
  let ago: FakeAgo;
  let waits: number[];
  const make = (over: Partial<ConstructorParameters<typeof AgoWriteClient>[0]> = {}) =>
    new AgoWriteClient({
      portalUrl: ago.portalUrl,
      token: 'tok-secret',
      sleep: async (ms) => {
        waits.push(ms);
      },
      random: () => 1,
      ...over,
    });

  beforeEach(() => {
    ago = new FakeAgo();
    waits = [];
    globalThis.fetch = ago.fetch as typeof fetch;
  });

  it('sends the token in the body, never in the address', async () => {
    await make().portalSelf();
    const r = ago.log[0]!;
    expect(r.url).not.toContain('tok-secret');
    expect(r.params.token).toBe('tok-secret');
    expect(r.method).toBe('POST');
  });

  it('waits out a 429 using Retry-After, then succeeds', async () => {
    ago.throttleNext = 2;
    ago.retryAfter = '3';
    const self = await make().portalSelf();
    expect(self.id).toBe('ORG1');
    expect(waits).toEqual([3000, 3000]);
    expect(ago.log).toHaveLength(3);
  });

  it('backs off exponentially when there is no Retry-After, and gives up after the cap', async () => {
    ago.throttleNext = 100;
    ago.retryAfter = null;
    const c = make();
    await expect(c.portalSelf()).rejects.toThrow(/throttling/);
    expect(waits).toHaveLength(MAX_THROTTLE_RETRIES);
    expect(waits[1]!).toBeGreaterThan(waits[0]!);
    expect(Math.max(...waits)).toBeLessThanOrEqual(60_000);
    expect(c.throttleWaits).toBe(MAX_THROTTLE_RETRIES);
  });

  it('treats an error envelope with code 429 as throttling too', async () => {
    ago.failPath = { contains: 'portals/self', code: 429, message: 'Too many requests', times: 1 };
    await make().portalSelf();
    expect(waits).toHaveLength(1);
  });

  it('turns an expired token into a sign-in error, without retrying', async () => {
    const c = make({ token: 'old' });
    await expect(c.portalSelf()).rejects.toBeInstanceOf(AgoTokenError);
    expect(ago.log).toHaveLength(1);
  });

  it('does not repeat a write after a dropped connection', async () => {
    globalThis.fetch = (async () => {
      throw new Error('socket hang up');
    }) as typeof fetch;
    const c = make();
    await expect(c.addFeatures(`https://services1.arcgis.com/ORG1/arcgis/rest/services/x/FeatureServer/0`, [{}])).rejects.toBeInstanceOf(AgoWriteError);
    // One attempt only: nothing slept.
    expect(waits).toHaveLength(0);
  });

  it('repeats a harmless call after a dropped connection', async () => {
    let n = 0;
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
      if (n++ === 0) throw new Error('socket hang up');
      return ago.fetch(...a);
    }) as typeof fetch;
    await expect(make().portalSelf()).resolves.toMatchObject({ id: 'ORG1' });
  });

  it('refuses to send the token to a server the portal does not list', async () => {
    const c = make();
    await expect(c.call('https://evil.example.test/rest/services/x/FeatureServer/0/addFeatures', {})).rejects.toThrow(/does not list/);
    expect(ago.log).toHaveLength(0);
    // A server the portal lists is fine, and so is an arcgis.com sibling on AGO.
    c.trustOrigin('https://gis.county.example');
    expect(c.allows('https://gis.county.example/arcgis/rest')).toBe(true);
    expect(c.allows('http://gis.county.example/x')).toBe(false);
    expect(c.allows('https://services1.arcgis.com/x')).toBe(true);
  });

  it('does not follow a redirect, so the token cannot be sent to another host', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response('', { status: 307, headers: { location: 'https://other.example.test/steal' } });
    }) as typeof fetch;
    await expect(make().portalSelf()).rejects.toThrow(/redirect/);
    expect(seen).toHaveLength(1);
    expect(seen.some((u) => u.includes('other.example.test'))).toBe(false);
  });

  it('does not follow a redirect on the code exchange either', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response('', { status: 308, headers: { location: 'https://other.example.test/steal' } });
    }) as typeof fetch;
    await expect(
      exchangeCode({ sharingRestBase: ago.portalUrl, clientId: 'c', redirectUri: 'https://p.example/cb', code: 'x', verifier: 'v' }),
    ).rejects.toThrow(/redirect/);
    expect(seen).toHaveLength(1);
  });

  it('does not treat a lookalike of arcgis.com as AGO', () => {
    const c = make();
    expect(c.allows('https://services1.arcgis.com.evil.test/x')).toBe(false);
    expect(c.allows('https://notarcgis.com/x')).toBe(false);
  });
});

// ------------------------------------------------------------- the export

function feature(id: string, props: Record<string, unknown>, coords: [number, number]): FeatureRecord {
  return { type: 'Feature', id, geometry: { type: 'Point', coordinates: coords }, properties: props } as FeatureRecord;
}

class Mem {
  items: ExportItem[] = [];
  layers = new Map<string, FeatureRecord[]>();
  attachments: ExportAttachment[] = [];
  objects = new Map<string, Buffer>();
  maps = new Map<string, MapRow>();

  source(): ExportSource {
    return {
      items: this.items,
      users: [],
      groups: [],
      members: [],
      attachmentCount: this.attachments.length,
      layerFeatures: (item, layerId) => {
        const all = this.layers.get(`${item.id}:${layerId}`) ?? [];
        return (async function* () {
          for (let i = 0; i < all.length; i += 2) yield all.slice(i, i + 2);
        })();
      },
      attachments: () =>
        (async function* (a: ExportAttachment[]) {
          yield a;
        })(this.attachments),
      openObject: async (key) => {
        const b = this.objects.get(key);
        if (!b) throw new Error(`missing ${key}`);
        return { body: Readable.from([b]), size: b.length };
      },
    };
  }

  store(): MapStore {
    return {
      get: async (k: MapKind, id: string) => this.maps.get(`${k}:${id}`) ?? null,
      put: async (r: MapRow) => {
        this.maps.set(`${r.kind}:${r.sourceId}`, r);
      },
    };
  }
}

const LAYER_ITEM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FILE_ITEM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MAP_ITEM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FILE_KEY = `item-file/o/${ORG}/dddddddd-dddd-4ddd-8ddd-dddddddddddd`;

function item(over: Partial<ExportItem> & Pick<ExportItem, 'id' | 'type' | 'title' | 'data'>): ExportItem {
  return {
    description: 'about',
    tags: ['t1'],
    ownerId: 'u',
    ownerUsername: 'owner',
    access: 'private',
    license: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-02'),
    shares: [],
    ...over,
  } as ExportItem;
}

function seed(): Mem {
  const m = new Mem();
  m.items.push(
    item({
      id: LAYER_ITEM,
      type: 'data_layer',
      title: 'Hydrants',
      data: {
        version: 3,
        layers: [
          {
            id: 'main',
            name: 'Hydrants',
            geometryType: 'point',
            fields: [
              { name: 'name', label: 'Name', type: 'string', nullable: true },
              { name: 'psi', label: 'PSI', type: 'number', nullable: true },
            ],
          },
          { id: 'inspections', name: 'Inspections', geometryType: null, fields: [{ name: 'note', label: 'Note', type: 'string', nullable: true }] },
        ],
      },
    }),
    item({ id: FILE_ITEM, type: 'file', title: 'Manual', data: { storageKey: FILE_KEY, fileName: 'manual.pdf' } }),
    item({ id: MAP_ITEM, type: 'map', title: 'A map', data: {} }),
  );
  m.layers.set(`${LAYER_ITEM}:main`, [
    feature('f1', { name: 'H1', psi: 60 }, [-100, 40]),
    feature('f2', { name: 'H2', psi: 55 }, [-101, 41]),
    feature('f3', { name: 'H3', psi: 70 }, [-102, 42]),
  ]);
  m.layers.set(`${LAYER_ITEM}:inspections`, [
    { type: 'Feature', id: 'i1', geometry: null, properties: { note: 'ok' } } as FeatureRecord,
    { type: 'Feature', id: 'i2', geometry: null, properties: { note: 'leak' } } as FeatureRecord,
  ]);
  m.attachments.push({
    id: 'a1',
    itemId: LAYER_ITEM,
    layerId: 'main',
    featureId: 'f2',
    fileName: 'photo.jpg',
    mime: 'image/jpeg',
    sizeBytes: 11,
    storageKey: 'att/1',
    createdAt: new Date(),
  } as ExportAttachment);
  m.objects.set('att/1', Buffer.from('photo bytes'));
  m.objects.set(FILE_KEY, Buffer.from('%PDF-1.7 manual'));
  return m;
}

const SELECTION: ExportSelection = { categories: ['feature_layers', 'files'], excludeItemIds: [], onChanged: 'skip' };

describe('export to ArcGIS against the fixture server', () => {
  let ago: FakeAgo;
  let mem: Mem;
  let client: AgoWriteClient;
  const waits: number[] = [];

  const newClient = async () => {
    const c = new AgoWriteClient({ portalUrl: ago.portalUrl, token: 'tok-secret', sleep: async (ms) => void waits.push(ms), random: () => 1 });
    for (const s of await c.trustedServers()) c.trustOrigin(s);
    return c;
  };
  const run = (selection: ExportSelection = SELECTION) =>
    runExport({
      orgId: ORG,
      source: mem.source(),
      selection,
      store: mem.store(),
      client,
      username: ago.username,
      progress: async () => undefined,
      cancelled: async () => false,
    });
  const writes = () => ago.log.filter((r) => /createService|addToDefinition|addFeatures|deleteFeatures|addAttachment|addItem|\/update|\/delete/.test(r.path));

  beforeEach(async () => {
    ago = new FakeAgo();
    mem = seed();
    waits.length = 0;
    globalThis.fetch = ago.fetch as typeof fetch;
    client = await newClient();
  });

  it('a dry run reads everything, sends nothing, and says what it will do', async () => {
    const plan = await planExport({ orgId: ORG, source: mem.source(), selection: SELECTION, store: mem.store(), client });
    expect(writes()).toHaveLength(0);
    expect(plan.layers).toHaveLength(1);
    expect(plan.layers[0]!.status).toBe('create');
    expect(plan.layers[0]!.layers.map((l) => [l.name, l.features, l.attachments])).toEqual([
      ['Hydrants', 3, 1],
      ['Inspections', 2, 0],
    ]);
    expect(plan.files[0]).toMatchObject({ title: 'Manual', status: 'create' });
    expect(plan.totals).toMatchObject({ layerItems: 1, features: 5, attachments: 1, files: 1 });
    // The map item is named as not sent, not dropped quietly.
    expect(plan.notSent).toEqual([
      { type: 'map', count: 1, reason: expect.objectContaining({ code: 'notSent.mapsLater', text: expect.stringMatching(/later step/) }) },
    ]);
  });

  it('counts match per layer after a run, with attachments and the file', async () => {
    const result = await run();
    expect(result.failed).toEqual([]);
    expect(result.sent.map((s) => [s.kind, s.title, s.features ?? null, s.attachments ?? null])).toEqual([
      ['feature_layer', 'Hydrants', 5, 1],
      ['file', 'Manual', null, null],
    ]);
    const svc = [...ago.services.values()][0]!;
    expect(svc.layers).toHaveLength(2);
    expect(svc.layers[0]!.features).toHaveLength(3);
    expect(svc.layers[1]!.features).toHaveLength(2);
    expect(svc.layers[0]!.def.hasAttachments).toBe(true);
    expect(svc.layers[1]!.def.hasAttachments).toBe(false);
    // The attachment landed on the object id of the feature it belongs to (f2).
    const f2 = svc.layers[0]!.features.find((f) => f.attributes[GRATIS_ID_FIELD] === 'f2')!;
    expect(svc.layers[0]!.attachments).toEqual([{ oid: f2.oid, fileName: 'photo.jpg', bytes: 11 }]);
    const file = [...ago.items.values()].find((i) => i.type === 'PDF')!;
    expect(file).toMatchObject({ title: 'Manual', fileName: 'manual.pdf', fileBytes: Buffer.byteLength('%PDF-1.7 manual') });
    // The geometry went over as Esri JSON in WGS84.
    expect(svc.layers[0]!.features[0]!.geometry).toMatchObject({ x: -100, y: 40, spatialReference: { wkid: 4326 } });
    // The token was never in an address.
    expect(ago.log.every((r) => !r.url.includes('tok-secret'))).toBe(true);
  });

  it('running again sends nothing new', async () => {
    await run();
    ago.log.length = 0;
    const second = await run();
    expect(second.sent).toEqual([]);
    expect(second.skipped.map((s) => s.reason)).toEqual([
      expect.objectContaining({ code: 'skip.unchanged', text: 'Already sent and unchanged.' }),
      expect.objectContaining({ code: 'skip.unchanged', text: 'Already sent and unchanged.' }),
    ]);
    expect(writes()).toHaveLength(0);
    expect(ago.services.size).toBe(1);
  });

  it('a changed layer is left alone by default and replaced on request', async () => {
    await run();
    mem.layers.get(`${LAYER_ITEM}:main`)!.push(feature('f4', { name: 'H4', psi: 40 }, [-103, 43]));
    ago.log.length = 0;
    const skipped = await run();
    expect(skipped.skipped[0]!.reason.text).toMatch(/changed since/);
    expect(skipped.skipped[0]!.reason.code).toBe('skip.changed');
    expect(writes()).toHaveLength(0);

    const planned = await planExport({ orgId: ORG, source: mem.source(), selection: { ...SELECTION, onChanged: 'replace' }, store: mem.store(), client });
    expect(planned.layers[0]!.status).toBe('changed_replace');

    const replaced = await run({ ...SELECTION, onChanged: 'replace' });
    expect(replaced.sent[0]).toMatchObject({ title: 'Hydrants', features: 6 });
    expect(ago.services.size).toBe(1);
    const svc = [...ago.services.values()][0]!;
    expect(svc.layers[0]!.features).toHaveLength(4);
    expect(svc.layers[1]!.features).toHaveLength(2);
    // Same item on the other side, so anything built on it keeps working.
    expect(ago.calls('/createService')).toHaveLength(0); // the log was cleared before the replace
  });

  it('does not replace a layer whose fields changed', async () => {
    await run();
    const it = mem.items[0]!;
    (it.data as { layers: Array<{ fields: unknown[] }> }).layers[0]!.fields.push({ name: 'extra', label: 'Extra', type: 'string', nullable: true });
    const res = await run({ ...SELECTION, onChanged: 'replace' });
    expect(res.skipped[0]!.reason.text).toMatch(/fields changed/);
    expect(res.skipped[0]!.reason.code).toBe('skip.schemaChanged');
  });

  it('an interrupted replace refills the same ArcGIS item instead of deleting it', async () => {
    await run();
    const itemId = [...ago.services.keys()][0]!;
    mem.layers.get(`${LAYER_ITEM}:main`)!.push(feature('f4', { name: 'H4', psi: 40 }, [-103, 43]));
    ago.failPath = { contains: '/FeatureServer/1/addFeatures', code: 500, message: 'boom', times: 1 };
    const first = await run({ ...SELECTION, onChanged: 'replace' });
    expect(first.failed).toHaveLength(1);
    expect(mem.maps.get(`feature_layer:${LAYER_ITEM}`)!.state).toBe('creating');
    ago.log.length = 0;
    const second = await run({ ...SELECTION, onChanged: 'replace' });
    expect(second.failed).toEqual([]);
    expect(ago.calls('/delete').filter((r) => r.path.includes('/items/'))).toHaveLength(0);
    expect(ago.calls('/createService')).toHaveLength(0);
    expect([...ago.services.keys()]).toEqual([itemId]);
    expect(ago.services.get(itemId)!.layers[0]!.features).toHaveLength(4);
  });

  it('gives each new service its own name, so a leftover cannot block a later run', async () => {
    await run();
    const [firstName] = [...ago.services.values()].map((s) => s.name);
    mem.maps.clear();
    await run();
    const names = [...ago.services.values()].map((s) => s.name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(names[0]).toBe(firstName);
  });

  it('leaves out an item the dry run never showed', async () => {
    const res = await runExport({
      planned: new Set([FILE_ITEM]),
      orgId: ORG,
      source: mem.source(),
      selection: SELECTION,
      store: mem.store(),
      client,
      username: ago.username,
      progress: async () => undefined,
      cancelled: async () => false,
    });
    expect(res.sent.map((s) => s.title)).toEqual(['Manual']);
    expect(res.notes.map((n) => n.text).join(' ')).toMatch(/Hydrants.*added after the dry run/);
    expect(res.notes.some((n) => n.code === 'note.addedAfterPlan')).toBe(true);
  });

  it('rebuilds a layer an earlier run left half done, without a second copy', async () => {
    ago.failPath = { contains: '/FeatureServer/1/addFeatures', code: 500, message: 'boom', times: 1 };
    const first = await run();
    expect(first.failed).toHaveLength(1);
    expect(mem.maps.get(`feature_layer:${LAYER_ITEM}`)!.state).toBe('creating');
    const stuck = ago.services.size;
    expect(stuck).toBe(1);

    const second = await run();
    expect(second.failed).toEqual([]);
    expect(ago.services.size).toBe(1); // the half-built one was removed, one rebuilt
    expect([...ago.services.values()][0]!.layers[0]!.features).toHaveLength(3);
    expect(mem.maps.get(`feature_layer:${LAYER_ITEM}`)!.state).toBe('done');
  });

  it('recreates something deleted on the ArcGIS side', async () => {
    await run();
    const firstId = [...ago.services.keys()][0]!;
    ago.services.delete(firstId);
    ago.items.delete(firstId);
    const again = await run();
    expect(again.sent.map((s) => s.title)).toEqual(['Hydrants']);
    expect(ago.services.size).toBe(1);
    expect([...ago.services.keys()][0]).not.toBe(firstId);
  });

  it('backs off on a 429 in the middle of a run and still finishes', async () => {
    const real = ago.fetch;
    let seen = 0;
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
      if (String(a[0]).includes('addFeatures') && seen++ === 0) ago.throttleNext = 2;
      return real(...a);
    }) as typeof fetch;
    const result = await run();
    expect(result.failed).toEqual([]);
    expect(waits.length).toBeGreaterThanOrEqual(2);
    expect(result.throttleWaits).toBeGreaterThanOrEqual(2);
    expect([...ago.services.values()][0]!.layers[0]!.features).toHaveLength(3);
  });

  it('stops at once when the sign-in has expired, keeping what was sent', async () => {
    const stale = new AgoWriteClient({ portalUrl: ago.portalUrl, token: 'expired', sleep: async () => undefined });
    await expect(
      runExport({
        orgId: ORG,
        source: mem.source(),
        selection: SELECTION,
        store: mem.store(),
        client: stale,
        username: ago.username,
        progress: async () => undefined,
        cancelled: async () => false,
      }),
    ).rejects.toBeInstanceOf(AgoTokenError);
  });

  it('stops between items when cancelled', async () => {
    let calls = 0;
    const result = await runExport({
      orgId: ORG,
      source: mem.source(),
      selection: SELECTION,
      store: mem.store(),
      client,
      username: ago.username,
      progress: async () => undefined,
      cancelled: async () => ++calls > 1,
    });
    expect(result.sent.map((s) => s.title)).toEqual(['Hydrants']);
    expect(result.notes.map((n) => n.text).join(' ')).toMatch(/cancelled/);
    expect(result.notes.some((n) => n.code === 'note.cancelled')).toBe(true);
  });

  it('refuses a service address on a server the portal does not list, and cleans up', async () => {
    const real = ago.fetch;
    globalThis.fetch = (async (...a: Parameters<typeof fetch>) => {
      const res = await real(...a);
      if (String(a[0]).endsWith('/createService')) {
        const body = (await res.json()) as Record<string, unknown>;
        body.encodedServiceURL = 'https://attacker.example.test/rest/services/x/FeatureServer';
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return res;
    }) as typeof fetch;
    const result = await run({ ...SELECTION, categories: ['feature_layers'] });
    expect(result.failed[0]!.error.text).toMatch(/does not list/);
    expect(result.failed[0]!.error.code).toBe('legacy.text');
    expect(ago.log.every((r) => !r.url.includes('attacker.example.test'))).toBe(true);
    expect(ago.services.size).toBe(0);
  });

  it('keeps excluded items and unselected categories out', async () => {
    const onlyFiles = await run({ ...SELECTION, categories: ['files'] });
    expect(onlyFiles.sent.map((s) => s.kind)).toEqual(['file']);
    expect(ago.services.size).toBe(0);
    const none = await run({ ...SELECTION, excludeItemIds: [FILE_ITEM, LAYER_ITEM] });
    expect(none.sent).toEqual([]);
  });

  it('keeps a file the stored key does not own out, and an unknown type, and says so', async () => {
    mem.items.push(item({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', type: 'file', title: 'Other org', data: { storageKey: 'item-file/o/22222222-2222-4222-8222-222222222222/x', fileName: 'x.pdf' } }));
    mem.items.push(item({ id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', type: 'file', title: 'Binary', data: { storageKey: `item-file/o/${ORG}/bin`, fileName: 'x.bin' } }));
    mem.objects.set(`item-file/o/${ORG}/bin`, Buffer.from('x'));
    const plan = await planExport({ orgId: ORG, source: mem.source(), selection: SELECTION, store: mem.store(), client });
    expect(plan.files.filter((f) => f.status === 'blocked').map((f) => f.title).sort()).toEqual(['Binary', 'Other org']);
    expect(plan.warnings.map((w) => w.text).join(' ')).toMatch(/not stored where files are kept/);
    expect(plan.warnings.some((w) => w.code === 'warn.fileKeyForeign')).toBe(true);
    const res = await run();
    expect(res.sent.filter((s) => s.kind === 'file')).toHaveLength(1);
  });
});

describe('selection', () => {
  it('hashes the same for the same choices in any order', () => {
    const a: ExportSelection = { categories: ['files', 'feature_layers'], excludeItemIds: ['b', 'a'], onChanged: 'skip' };
    const b: ExportSelection = { categories: ['feature_layers', 'files'], excludeItemIds: ['a', 'b'], onChanged: 'skip' };
    expect(selectionHash(a)).toBe(selectionHash(b));
    expect(selectionHash({ ...a, onChanged: 'replace' })).not.toBe(selectionHash(a));
  });
});

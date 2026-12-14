// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AuthUser } from '../auth/auth-sync.service.js';
import type { ItemsService } from '../items/items.service.js';
import { loadBookBasemapCandidates } from './map-book-basemap-candidates.js';

const user = { id: 'u1', orgId: 'o1' } as unknown as AuthUser;
const LAYER = '11111111-2222-4333-8444-555555555555';

function items(layer: Record<string, unknown>, rows: unknown[]) {
  return {
    list: jest.fn(async () => rows),
    get: jest.fn(async () => layer),
  } as unknown as ItemsService;
}

const hosted = (orgId = 'o1') => ({
  id: 'bm-own',
  type: 'basemap',
  title: 'Our drone mosaic',
  orgId,
  access: 'private',
  data: {
    version: 1,
    kind: 'tile-url',
    tileUrl: `/api/tile-layer/${LAYER}/{z}/{x}/{y}.png`,
  },
});

describe('loadBookBasemapCandidates', () => {
  const old = process.env.PORTAL_BASE_URL;
  afterEach(() => {
    if (old === undefined) delete process.env.PORTAL_BASE_URL;
    else process.env.PORTAL_BASE_URL = old;
  });

  it('reads the hosted layer extent from the tile_layer item row', async () => {
    const layer = { id: LAYER, type: 'tile_layer', bbox: [-81, 38, -79, 40], data: { format: 'pmtiles' } };
    const out = await loadBookBasemapCandidates(items(layer, [hosted()]), undefined, user);
    expect(out).toHaveLength(1);
    expect(out[0]!.coverage).toEqual([-81, 38, -79, 40]);
  });

  it('falls back to data.bbox, and to unknown when the layer has no extent', async () => {
    const old1 = { id: LAYER, type: 'tile_layer', bbox: [], data: { bbox: [1, 2, 3, 4] } };
    expect((await loadBookBasemapCandidates(items(old1, [hosted()]), undefined, user))[0]!.coverage).toEqual([1, 2, 3, 4]);
    const none = { id: LAYER, type: 'tile_layer', bbox: [], data: {} };
    expect((await loadBookBasemapCandidates(items(none, [hosted()]), undefined, user))[0]!.coverage).toBeNull();
  });

  it('finds the layer behind an absolute address on the portal host', async () => {
    process.env.PORTAL_BASE_URL = 'https://gis.example.org';
    const row = hosted();
    (row.data as { tileUrl: string }).tileUrl = `https://gis.example.org/api/tile-layer/${LAYER}/{z}/{x}/{y}.png`;
    const layer = { id: LAYER, type: 'tile_layer', bbox: [5, 6, 7, 8], data: {} };
    expect((await loadBookBasemapCandidates(items(layer, [row]), undefined, user))[0]!.coverage).toEqual([5, 6, 7, 8]);
  });

  it('leaves out another organizations basemaps', async () => {
    const layer = { id: LAYER, type: 'tile_layer', bbox: [1, 2, 3, 4], data: {} };
    expect(await loadBookBasemapCandidates(items(layer, [hosted('o2')]), undefined, user)).toEqual([]);
  });
});

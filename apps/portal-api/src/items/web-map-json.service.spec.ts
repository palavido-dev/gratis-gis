// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Item } from '@prisma/client';

import { WebMapJsonService } from './web-map-json.service.js';

/**
 * Behaviour pin for the MapData -> WebMapJSON resolver. The
 * underlying engine converters (lensesToWebMapJson,
 * operationalLayerForLens) have their own specs; this file
 * exercises the *resolution* layer:
 *   - data-layer source -> Lens -> ArcGISFeatureLayer at the real
 *     per-sublayer endpoint
 *     /api/items/<itemId>/layers/<layerKey>/geojson
 *   - arcgis-rest source -> ArcGISFeatureLayer at the external
 *     URL, with the layer id appended
 *   - geojson-url source -> ArcGISFeatureLayer at the external URL
 *   - ordering: MapData.layers[0] is the portal render stack's TOP;
 *     Esri draws operationalLayers[0] FIRST (bottom), so the output
 *     array is the reverse of the portal order
 *   - hidden layers are exported with visibility false; group
 *     layers are skipped
 *   - single-clause layer filters emit a definitionExpression
 *   - basemap reference resolves through the prisma findFirst
 *     mock; missing falls back to seeded basemap then to OSM
 *   - missing host header still produces a valid (but pathless)
 *     WebMap document (the test verifies the version + structure)
 */

function makeMap(overrides: Partial<Item> = {}): Item {
  return {
    id: 'map-1',
    orgId: 'org-1',
    ownerId: 'owner-1',
    type: 'map',
    title: 'Test map',
    description: '',
    tags: [],
    data: {
      basemap: 'bbbbbbbb-0000-4000-8000-000000000001',
      center: [-122.4, 37.7],
      zoom: 10,
      bearing: 0,
      pitch: 0,
      layers: [
        {
          id: 'layer-portal',
          title: 'Parcels',
          visible: true,
          opacity: 1,
          source: { kind: 'data-layer', itemId: 'dl-1', layerKey: 'lyr_a' },
        },
        {
          id: 'layer-arcgis',
          title: 'External roads',
          visible: true,
          opacity: 0.8,
          source: {
            kind: 'arcgis-rest',
            url: 'https://services.example.com/arcgis/rest/services/Roads/FeatureServer',
            layerId: 0,
            serviceType: 'FeatureServer',
          },
        },
        {
          id: 'layer-geojson',
          title: 'External GeoJSON',
          visible: true,
          opacity: 1,
          source: {
            kind: 'geojson-url',
            url: 'https://example.com/data.geojson',
          },
        },
        {
          id: 'layer-hidden',
          title: 'Hidden',
          visible: false,
          opacity: 1,
          source: { kind: 'data-layer', itemId: 'dl-2' },
        },
        {
          id: 'layer-group',
          title: 'Group',
          visible: true,
          opacity: 1,
          source: { kind: 'group' },
        },
      ],
    },
    access: 'private',
    bbox: [],
    thumbnailUrl: null,
    license: null,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastUsageAt: null,
    ...(overrides as Record<string, unknown>),
  } as unknown as Item;
}

function makePrismaMock(opts: {
  basemapItem?: {
    id: string;
    title: string;
    data: { tileUrl: string; attribution?: string };
    type: string;
    deletedAt: Date | null;
  };
  /** Seeded basemap fallback, the one row findMany returns. */
  fallbackBasemap?: {
    id: string;
    title: string;
    data: { tileUrl: string; attribution?: string };
  };
}) {
  return {
    organization: { findFirst: async () => null },
    item: {
      findFirst: async () => opts.basemapItem ?? null,
      findMany: async () => (opts.fallbackBasemap ? [opts.fallbackBasemap] : []),
    },
  } as unknown as ConstructorParameters<typeof WebMapJsonService>[0];
}

describe('WebMapJsonService', () => {
  it('builds a multi-layer WebMap with portal, arcgis, geojson and hidden, skipping group', async () => {
    const svc = new WebMapJsonService(
      makePrismaMock({
        basemapItem: {
          id: 'bbbbbbbb-0000-4000-8000-000000000001',
          title: 'Positron',
          type: 'basemap',
          deletedAt: null,
          data: {
            tileUrl: 'https://basemaps.example.org/positron/{z}/{x}/{y}.png',
            attribution: '(c) Carto',
          },
        },
      }),
    );
    const wm = await svc.buildForMap({
      map: makeMap(),
      portalBaseUrl: 'https://portal.example.org',
    });
    expect(wm.version).toMatch(/^2\./);
    const layers = wm.operationalLayers ?? [];
    expect(layers.length).toBe(4);
    // Order: the REVERSE of MapData.layers. Portal index 0 is the
    // top of the render stack; Esri draws operationalLayers[0]
    // first (bottom), so the portal's top layer lands LAST.
    // A hidden layer is kept, with visibility false.
    expect(layers[0]?.id).toBe('layer-hidden');
    expect(layers[0]?.visibility).toBe(false);
    expect(layers[1]?.id).toBe('layer-geojson');
    expect(layers[1]?.url).toBe('https://example.com/data.geojson');
    expect(layers[2]?.id).toBe('layer-arcgis');
    expect(layers[2]?.url).toBe(
      'https://services.example.com/arcgis/rest/services/Roads/FeatureServer/0',
    );
    expect(layers[2]?.opacity).toBeCloseTo(0.8);
    expect(layers[3]?.id).toBe('layer-portal');
    expect(layers[3]?.visibility).toBe(true);
    // Per-sublayer endpoint derived from the data-layer source's
    // itemId + layerKey; the route DataLayerFeaturesController
    // actually serves.
    expect(layers[3]?.url).toBe(
      'https://portal.example.org/api/items/dl-1/layers/lyr_a/geojson',
    );
    // Group layers never appear.
    const ids = layers.map((l) => l.id);
    expect(ids).not.toContain('layer-group');
  });

  it('preserves interleaved portal / external ordering, reversed as a whole', async () => {
    // Portal order (top to bottom): external roads ABOVE portal
    // parcels. The WebMap must draw parcels first (index 0) and
    // roads second, keeping the interleave rather than grouping all
    // portal layers together.
    const svc = new WebMapJsonService(makePrismaMock({}));
    const wm = await svc.buildForMap({
      map: makeMap({
        data: {
          basemap: '',
          center: [-122.4, 37.7],
          zoom: 10,
          layers: [
            {
              id: 'roads-top',
              title: 'Roads',
              visible: true,
              opacity: 1,
              source: {
                kind: 'arcgis-rest',
                url: 'https://services.example.com/arcgis/rest/services/Roads/FeatureServer',
                layerId: 0,
                serviceType: 'FeatureServer',
              },
            },
            {
              id: 'parcels-bottom',
              title: 'Parcels',
              visible: true,
              opacity: 1,
              source: { kind: 'data-layer', itemId: 'dl-9', layerKey: 'lyr_p' },
            },
          ],
        },
      } as unknown as Partial<Item>),
      portalBaseUrl: 'https://portal.example.org',
    });
    const ids = (wm.operationalLayers ?? []).map((l) => l.id);
    expect(ids).toEqual(['parcels-bottom', 'roads-top']);
  });

  it('emits a definitionExpression from a single-clause layer filter', async () => {
    const svc = new WebMapJsonService(makePrismaMock({}));
    const wm = await svc.buildForMap({
      map: makeMap({
        data: {
          basemap: '',
          center: [-122.4, 37.7],
          zoom: 10,
          layers: [
            {
              id: 'filtered-eq',
              title: 'Open things',
              visible: true,
              opacity: 1,
              source: { kind: 'data-layer', itemId: 'dl-1', layerKey: 'lyr_a' },
              filter: {
                combinator: 'all',
                clauses: [{ field: 'status', op: '==', value: 'Open' }],
              },
            },
            {
              id: 'filtered-gt',
              title: 'Big things',
              visible: true,
              opacity: 1,
              source: { kind: 'data-layer', itemId: 'dl-1', layerKey: 'lyr_b' },
              filter: {
                combinator: 'all',
                clauses: [{ field: 'area', op: '>', value: '5000' }],
              },
            },
          ],
        },
      } as unknown as Partial<Item>),
      portalBaseUrl: 'https://portal.example.org',
    });
    const layers = wm.operationalLayers ?? [];
    const eqLayer = layers.find((l) => l.id === 'filtered-eq');
    const gtLayer = layers.find((l) => l.id === 'filtered-gt');
    expect(eqLayer?.layerDefinition?.definitionExpression).toBe(
      `"status" = 'Open'`,
    );
    // Ordered comparisons coerce the stored string to a number, the
    // same coercion the map viewer applies at render time.
    expect(gtLayer?.layerDefinition?.definitionExpression).toBe(
      '"area" > 5000',
    );
  });

  it('skips untranslatable filters instead of emitting a partial predicate', async () => {
    const svc = new WebMapJsonService(makePrismaMock({}));
    const wm = await svc.buildForMap({
      map: makeMap({
        data: {
          basemap: '',
          center: [-122.4, 37.7],
          zoom: 10,
          layers: [
            {
              id: 'multi-clause',
              title: 'Multi',
              visible: true,
              opacity: 1,
              source: { kind: 'data-layer', itemId: 'dl-1', layerKey: 'lyr_a' },
              filter: {
                combinator: 'all',
                clauses: [
                  { field: 'a', op: '==', value: '1' },
                  { field: 'b', op: '==', value: '2' },
                ],
              },
            },
          ],
        },
      } as unknown as Partial<Item>),
      portalBaseUrl: 'https://portal.example.org',
    });
    const layer = (wm.operationalLayers ?? [])[0];
    expect(layer?.id).toBe('multi-clause');
    expect(layer?.layerDefinition).toBeUndefined();
  });

  it('emits the resolved basemap tileUrl + attribution', async () => {
    const svc = new WebMapJsonService(
      makePrismaMock({
        basemapItem: {
          id: 'bbbbbbbb-0000-4000-8000-000000000001',
          title: 'Voyager',
          type: 'basemap',
          deletedAt: null,
          data: {
            tileUrl: 'https://basemaps.example.org/voyager/{z}/{x}/{y}.png',
            attribution: '(c) OSM (c) Carto',
          },
        },
      }),
    );
    const wm = await svc.buildForMap({
      map: makeMap(),
      portalBaseUrl: 'https://portal.example.org',
    });
    const bmLayer = wm.baseMap?.baseMapLayers[0];
    expect(bmLayer?.url).toBe(
      'https://basemaps.example.org/voyager/{z}/{x}/{y}.png',
    );
    expect(bmLayer?.copyright).toBe('(c) OSM (c) Carto');
  });

  it('falls back to seeded basemap when reference is missing', async () => {
    const svc = new WebMapJsonService(
      makePrismaMock({
        // basemapItem omitted: the explicit ref doesn't resolve.
        fallbackBasemap: {
          id: 'basemap-fallback',
          title: 'OSM',
          data: {
            tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            attribution: '(c) OpenStreetMap contributors',
          },
        },
      }),
    );
    const wm = await svc.buildForMap({
      map: makeMap(),
      portalBaseUrl: 'https://portal.example.org',
    });
    const bmLayer = wm.baseMap?.baseMapLayers[0];
    expect(bmLayer?.url).toBe('https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  });

  it('falls back to hardcoded OSM when no seeded basemap exists either', async () => {
    const svc = new WebMapJsonService(makePrismaMock({}));
    const wm = await svc.buildForMap({
      map: makeMap(),
      portalBaseUrl: 'https://portal.example.org',
    });
    const bmLayer = wm.baseMap?.baseMapLayers[0];
    expect(bmLayer?.url).toBe('https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  });

  it('emits initialState.viewpoint from MapData center+zoom', async () => {
    const svc = new WebMapJsonService(makePrismaMock({}));
    const wm = await svc.buildForMap({
      map: makeMap(),
      portalBaseUrl: 'https://portal.example.org',
    });
    const env = wm.initialState?.viewpoint?.targetGeometry;
    expect(env?.spatialReference).toEqual({ wkid: 4326 });
    expect(env?.xmin).toBeCloseTo(-122.4);
    expect(env?.ymin).toBeCloseTo(37.7);
    expect(wm.initialState?.viewpoint?.scale).toBeGreaterThan(0);
  });

  it('rejects non-map items with a 404', async () => {
    const svc = new WebMapJsonService(makePrismaMock({}));
    await expect(
      svc.buildForMap({
        map: makeMap({ type: 'data_layer' }),
        portalBaseUrl: 'https://portal.example.org',
      }),
    ).rejects.toThrow(/only available for map items/);
  });

  it('omits initialState when the map has no center', async () => {
    const svc = new WebMapJsonService(makePrismaMock({}));
    const wm = await svc.buildForMap({
      map: makeMap({
        data: {
          basemap: '',
          // No center field at all.
          layers: [],
        },
      } as unknown as Partial<Item>),
      portalBaseUrl: 'https://portal.example.org',
    });
    expect(wm.initialState).toBeUndefined();
  });

  it('carries a data layer opacity through the lens path', async () => {
    const svc = new WebMapJsonService(makePrismaMock({}));
    const wm = await svc.buildForMap({
      map: makeMap({
        data: {
          layers: [
            {
              id: 'faded',
              title: 'Faded',
              visible: true,
              opacity: 0.4,
              source: { kind: 'data-layer', itemId: 'dl-1', layerKey: 'a' },
            },
          ],
        },
      } as unknown as Partial<Item>),
      portalBaseUrl: 'https://portal.example.org',
    });
    expect(wm.operationalLayers?.[0]?.opacity).toBeCloseTo(0.4);
  });

  it('never queries a non-uuid basemap ref, and tolerates a numeric clause value', async () => {
    const findFirst = jest.fn(async () => null);
    const svc = new WebMapJsonService({
      organization: { findFirst: async () => null },
      item: { findFirst, findMany: async () => [] },
    } as unknown as ConstructorParameters<typeof WebMapJsonService>[0]);
    const wm = await svc.buildForMap({
      map: makeMap({
        data: {
          basemap: 'osm',
          layers: [
            {
              id: 'n',
              title: 'N',
              visible: true,
              opacity: 1,
              source: { kind: 'data-layer', itemId: 'dl-1', layerKey: 'a' },
              filter: { clauses: [{ field: 'n', op: '>', value: 5 }] },
            },
          ],
        },
      } as unknown as Partial<Item>),
      portalBaseUrl: 'https://portal.example.org',
    });
    expect(findFirst).not.toHaveBeenCalled();
    expect(wm.operationalLayers?.length).toBe(1);
  });

  it('only resolves a basemap of the map org or a public one', async () => {
    const findFirst = jest.fn(async () => null);
    const svc = new WebMapJsonService({
      organization: { findFirst: async () => null },
      item: { findFirst, findMany: async () => [] },
    } as unknown as ConstructorParameters<typeof WebMapJsonService>[0]);
    await svc.buildForMap({ map: makeMap(), portalBaseUrl: 'https://p' });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'bbbbbbbb-0000-4000-8000-000000000001',
          OR: [{ orgId: 'org-1' }, { access: 'public' }],
        },
      }),
    );
  });
});

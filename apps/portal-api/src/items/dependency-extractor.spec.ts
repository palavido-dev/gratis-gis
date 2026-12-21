// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  extractDependencies,
  REFERENCER_TYPES,
} from './dependency-extractor.js';

describe('extractDependencies for derived_layer', () => {
  it('emits the source data layer as a hard forward edge', () => {
    const result = extractDependencies({
      type: 'derived_layer' as const,
      data: {
        version: 1,
        source: {
          kind: 'data_layer',
          itemId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        },
        pipeline: [
          { tool: 'buffer', params: { distance: 100, unit: 'meters' } },
        ],
        featureLimit: 1000,
        outputSchema: [],
        bbox: [],
      },
    });
    expect(result.itemIds).toEqual([
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    ]);
    expect(result.urls).toEqual([]);
  });

  it('emits clip otherSource as a hard forward edge (SEC-otherSource-acl)', () => {
    const result = extractDependencies({
      type: 'derived_layer' as const,
      data: {
        version: 1,
        source: {
          kind: 'data_layer',
          itemId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        },
        pipeline: [
          {
            tool: 'clip',
            params: {
              otherSource: {
                kind: 'data_layer',
                itemId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
              },
            },
          },
        ],
        featureLimit: 1000,
        outputSchema: [],
        bbox: [],
      },
    });
    expect(result.itemIds.sort()).toEqual([
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    ].sort());
  });

  it('returns no edges when the source ref is missing', () => {
    const result = extractDependencies({
      type: 'derived_layer' as const,
      data: { version: 1, pipeline: [] },
    });
    expect(result).toEqual({ itemIds: [], urls: [] });
  });

  it('returns no edges when source.itemId is the empty string', () => {
    const result = extractDependencies({
      type: 'derived_layer' as const,
      data: {
        version: 1,
        source: { kind: 'data_layer', itemId: '' },
        pipeline: [],
      },
    });
    expect(result).toEqual({ itemIds: [], urls: [] });
  });
});

describe('extractDependencies for map layer sources', () => {
  it('emits point-cloud and postgis-live item refs (#179 unit 3)', () => {
    const result = extractDependencies({
      type: 'map' as const,
      data: {
        version: 1,
        basemap: '',
        layers: [
          {
            id: 'l1',
            source: {
              kind: 'point-cloud',
              itemId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
              dataUrl: '/api/portal/point-cloud/x/file.copc.laz',
            },
          },
          {
            id: 'l2',
            source: {
              kind: 'postgis-live',
              serviceItemId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
              tableName: 'public.parcels',
            },
          },
        ],
      },
    });
    expect(result.itemIds.sort()).toEqual([
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
    ]);
  });

  it('keeps a basemap item id and drops a built-in style name', () => {
    const itemId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    expect(
      extractDependencies({
        type: 'map' as const,
        data: { version: 1, basemap: itemId, layers: [] },
      }).itemIds,
    ).toEqual([itemId]);
    expect(
      extractDependencies({
        type: 'map' as const,
        data: { version: 1, basemap: 'positron', layers: [] },
      }).itemIds,
    ).toEqual([]);
  });
});

describe('extractDependencies for terrain (#186 / #211)', () => {
  it('emits every terrain stack entry plus the legacy mirror', () => {
    const result = extractDependencies({
      type: 'map' as const,
      data: {
        version: 1,
        basemap: '',
        layers: [],
        terrain: {
          itemId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
          tileUrl: 'cog:///api/portal/tile-layer/x/file.cog',
          stack: [
            { itemId: 'dddddddd-dddd-dddd-dddd-dddddddddddd', tileUrl: 'u1' },
            { itemId: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', tileUrl: 'u2' },
          ],
        },
      },
    });
    expect(result.itemIds).toContain(
      'dddddddd-dddd-dddd-dddd-dddddddddddd',
    );
    expect(result.itemIds).toContain(
      'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    );
  });
});

describe('extractDependencies for preferredElevationItemId (#211)', () => {
  it('emits the DEM ref from tile_layer and point_cloud items', () => {
    for (const type of ['tile_layer', 'point_cloud'] as const) {
      const result = extractDependencies({
        type,
        data: {
          version: 1,
          preferredElevationItemId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
        },
      });
      expect(result.itemIds).toEqual([
        'ffffffff-ffff-ffff-ffff-ffffffffffff',
      ]);
    }
  });
});

describe('extractDependencies for custom web_app', () => {
  // Custom Web App items live as type='web_app' with
  // data.template='custom'. The dep walk must reach the app-level
  // mapId, every per-Map-widget mapId override, and every target's
  // dataLayerId so the cascade-on-public dialog (#310) doesn't
  // silently dismiss when the author makes a custom app public
  // that embeds private maps / private data_layers (the WV Parcel
  // Viewer symptom).
  const buildCustom = (custom: Record<string, unknown>) => ({
    type: 'web_app' as const,
    data: {
      template: 'custom',
      config: { template: 'custom', custom },
    },
  });

  it('emits the app-level mapId and every target dataLayerId', () => {
    const result = extractDependencies(
      buildCustom({
        version: 3,
        mapId: '11111111-1111-4111-8111-111111111111',
        targets: [
          {
            dataLayerId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
            layerKey: 'layer-1',
          },
          {
            dataLayerId: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
            layerKey: 'layer-2',
          },
        ],
        pages: [],
      }),
    );
    expect([...result.itemIds].sort()).toEqual([
      '11111111-1111-4111-8111-111111111111',
      'dddddddd-dddd-dddd-dddd-dddddddddddd',
      'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    ]);
    expect(result.urls).toEqual([]);
  });

  it('emits per-Map-widget mapId overrides across pages', () => {
    const result = extractDependencies(
      buildCustom({
        version: 3,
        targets: [],
        pages: [
          {
            id: 'home',
            title: 'Home',
            widgets: [
              {
                id: 'w1',
                kind: 'map',
                config: {
                  kind: 'map',
                  mapId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
                },
              },
              {
                id: 'w2',
                kind: 'text',
                config: { kind: 'text', markdown: '' },
              },
            ],
          },
          {
            id: 'second',
            title: 'Second',
            widgets: [
              {
                id: 'w3',
                kind: 'map',
                config: {
                  kind: 'map',
                  mapId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
                },
              },
            ],
          },
        ],
      }),
    );
    expect([...result.itemIds].sort()).toEqual([
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    ]);
  });

  it('finds data layers through v5 sources, not just v4 targets', () => {
    // The v4 to v5 migration runs on the CLIENT, on load, so this
    // code sees whichever shape was last saved. Reading only one
    // would leave the public-share cascade warning blank for half
    // the apps in an org: a sharing warning failing silently, which
    // is the worst way for it to be wrong.
    const result = extractDependencies(
      buildCustom({
        version: 5,
        targets: [],
        sources: [
          { id: 's0', layer: { dataLayerId: '22222222-2222-4222-8222-222222222222', layerKey: 'a' } },
          { id: 's1', layer: { dataLayerId: '33333333-3333-4333-8333-333333333333', layerKey: 'b' } },
        ],
        pages: [],
      } as unknown as Parameters<typeof buildCustom>[0]),
    );
    expect(result.itemIds.sort()).toEqual(['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']);
  });

  it('still finds them through v4 targets', () => {
    const result = extractDependencies(
      buildCustom({
        version: 4,
        targets: [{ dataLayerId: '44444444-4444-4444-8444-444444444444', layerKey: 'a' }],
        pages: [],
      }),
    );
    expect(result.itemIds).toEqual(['44444444-4444-4444-8444-444444444444']);
  });

  it('does not double-count a layer named by both shapes', () => {
    // An app saved by this client carries both for one release.
    const result = extractDependencies(
      buildCustom({
        version: 5,
        targets: [{ dataLayerId: '22222222-2222-4222-8222-222222222222', layerKey: 'a' }],
        sources: [
          { id: 's0', layer: { dataLayerId: '22222222-2222-4222-8222-222222222222', layerKey: 'a' } },
        ],
        pages: [],
      } as unknown as Parameters<typeof buildCustom>[0]),
    );
    expect(result.itemIds).toEqual(['22222222-2222-4222-8222-222222222222']);
  });

  it('returns no edges for an empty custom app', () => {
    const result = extractDependencies(
      buildCustom({ version: 3, targets: [], pages: [] }),
    );
    expect(result).toEqual({ itemIds: [], urls: [] });
  });

  it('emits file-item asset refs from image widgets', () => {
    const result = extractDependencies(
      buildCustom({
        version: 3,
        targets: [],
        pages: [
          {
            id: 'home',
            title: 'Home',
            widgets: [
              {
                id: 'w1',
                kind: 'image',
                config: {
                  kind: 'image',
                  asset: {
                    kind: 'file-item',
                    itemId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
                    cachedUrl:
                      '/api/portal/storage/private/item-file/some-key',
                  },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(result.itemIds).toEqual([
      'ffffffff-ffff-ffff-ffff-ffffffffffff',
    ]);
  });

  it('skips external-url asset refs', () => {
    const result = extractDependencies(
      buildCustom({
        version: 3,
        targets: [],
        pages: [
          {
            id: 'home',
            title: 'Home',
            widgets: [
              {
                id: 'w1',
                kind: 'image',
                config: {
                  kind: 'image',
                  asset: {
                    kind: 'external-url',
                    url: 'https://cdn.example.com/logo.png',
                  },
                },
              },
            ],
          },
        ],
      }),
    );
    expect(result).toEqual({ itemIds: [], urls: [] });
  });

  it('emits themePresetId only when it looks like a UUID', () => {
    // UUID-shape -> portal-item ref, must be in the dep graph.
    const uuidResult = extractDependencies(
      buildCustom({
        version: 3,
        themePresetId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
        targets: [],
        pages: [],
      }),
    );
    expect(uuidResult.itemIds).toEqual([
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
    ]);

    // Starter-kind string -> in-process registry lookup, NOT an item.
    // Pass-through unchanged on emit.
    const starterResult = extractDependencies(
      buildCustom({
        version: 3,
        themePresetId: 'forest',
        targets: [],
        pages: [],
      }),
    );
    expect(starterResult.itemIds).toEqual([]);
  });

  it('emits print templateIds for Print widgets at any nesting depth', () => {
    const result = extractDependencies(
      buildCustom({
        version: 3,
        targets: [],
        pages: [
          {
            id: 'home',
            title: 'Home',
            widgets: [
              {
                id: 'topbar',
                kind: 'container',
                config: {
                  kind: 'container',
                  position: 'sticky-top',
                  layout: 'row',
                  widgets: [
                    {
                      id: 'print-w',
                      kind: 'print',
                      config: {
                        kind: 'print',
                        mapWidgetId: 'm1',
                        templateIds: [
                          '11111111-1111-1111-1111-111111111111',
                          '22222222-2222-2222-2222-222222222222',
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    expect([...result.itemIds].sort()).toEqual([
      '11111111-1111-1111-1111-111111111111',
      '22222222-2222-2222-2222-222222222222',
    ]);
  });

  it('emits basemap-gallery basemapIds', () => {
    const result = extractDependencies(
      buildCustom({
        version: 3,
        targets: [],
        pages: [
          {
            id: 'home',
            title: 'Home',
            widgets: [
              {
                id: 'bg',
                kind: 'basemap-gallery',
                config: {
                  kind: 'basemap-gallery',
                  basemapIds: ['33333333-3333-3333-3333-333333333333'],
                },
              },
            ],
          },
        ],
      }),
    );
    expect(result.itemIds).toEqual(['33333333-3333-3333-3333-333333333333']);
  });

  it('skips legacy image widgets with only bare url', () => {
    // Legacy widgets pre-AssetRef have `url` but no `asset`. The
    // extractor can't recover an itemId from a URL synchronously,
    // so these are intentionally not crawled. Surfaced as a separate
    // future task: a one-off migration that backfills AssetRef from
    // any URL pointing at /api/portal/storage/private/item-file/...
    const result = extractDependencies(
      buildCustom({
        version: 3,
        targets: [],
        pages: [
          {
            id: 'home',
            title: 'Home',
            widgets: [
              {
                id: 'w1',
                kind: 'image',
                config: {
                  kind: 'image',
                  url: '/api/portal/storage/private/item-file/some-key',
                },
              },
            ],
          },
        ],
      }),
    );
    expect(result).toEqual({ itemIds: [], urls: [] });
  });
});

describe('map geocoder and geocoder referencers', () => {
  it('emits a map geocoderId', () => {
    const result = extractDependencies({
      type: 'map' as const,
      data: {
        layers: [],
        geocoderId: '44444444-4444-4444-4444-444444444444',
      },
    } as never);
    expect(result.itemIds).toEqual(['44444444-4444-4444-4444-444444444444']);
  });

  it('scans geocoding_service items as referencers', () => {
    // Without this the reverse edge to the source layer never shows.
    expect(REFERENCER_TYPES).toContain('geocoding_service');
  });
});

describe('extractDependencies for data_collection', () => {
  it('lists the map, the form bindings and the target layers', () => {
    const result = extractDependencies({
      type: 'data_collection' as const,
      data: {
        version: 1,
        mapId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        formBindings: {
          k: { formItemId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
        },
        targets: [{ dataLayerId: 'cccccccc-cccc-cccc-cccc-cccccccccccc' }],
      },
    });
    expect([...result.itemIds].sort()).toEqual([
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
    ]);
  });

  it('depends on its target layers when there is no map', () => {
    const result = extractDependencies({
      type: 'data_collection' as const,
      data: {
        version: 1,
        targets: [{ dataLayerId: 'cccccccc-cccc-cccc-cccc-cccccccccccc' }],
      },
    });
    expect(result.itemIds).toEqual(['cccccccc-cccc-cccc-cccc-cccccccccccc']);
  });

  it('lists the utility network a collection traces', () => {
    const result = extractDependencies({
      type: 'data_collection' as const,
      data: {
        version: 1,
        mapId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        networkId: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      },
    });
    expect([...result.itemIds].sort()).toEqual([
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'dddddddd-dddd-dddd-dddd-dddddddddddd',
    ]);
  });
});

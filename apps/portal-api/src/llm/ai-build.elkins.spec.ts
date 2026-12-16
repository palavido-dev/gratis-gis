// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CustomAppData, MapData, WebAppData } from '@gratis-gis/shared-types';

import { AiBuildService, renderBuildPrompt } from './ai-build.service.js';
import type { CatalogLayer } from './build-plan.js';

/**
 * The prompt from issue 876, answered by a recorded model reply:
 * "Create a 3d map of buildings in Elkins and color them into classes
 * based on their height. Also create an app that uses this map and
 * allows users to search what else is around a building."
 *
 * The model is replaced by its recorded answer and the layer's rows by
 * a histogram, so this runs without a database and checks what the
 * service builds from them.
 */

const BUILDINGS = '44444444-4444-4444-8444-444444444444';

const RECORDED_ANSWER = JSON.stringify({
  summary: 'A 3D map of Elkins buildings colored by height, and an app to see what is around a building.',
  layers: [{ ref: 'buildings', reuseItemId: BUILDINGS, title: 'Buildings' }],
  map: {
    title: 'Elkins buildings in 3D',
    center: [-79.8467, 38.9262],
    zoom: 16,
    pitch: 60,
    layers: [
      {
        ref: 'buildings',
        color: '#21466e',
        renderer: { kind: 'class-breaks', field: 'height', classes: 4, method: 'natural', ramp: 'Oranges' },
        extrusion: { field: 'height', unit: 'meters' },
      },
    ],
  },
  app: { title: 'Around a building', widgets: ['whats-here', 'search', 'legend'] },
  notDone: ['Show shadows for the time of day: shadows are not a map setting.'],
});

const catalog: CatalogLayer[] = [
  {
    id: BUILDINGS,
    title: 'Buildings',
    layerKey: 'buildings',
    geometry: 'polygon',
    fields: ['name', 'height'],
    fieldTypes: { name: 'string', height: 'number' },
  },
];

/** Three clear groups of heights: low sheds, houses, and a few tall blocks. */
const histogram = {
  min: 2,
  max: 40,
  bins: [
    ...[2, 3, 4].map((lower) => ({ lower, upper: lower + 1, count: 300 })),
    ...[8, 9, 10].map((lower) => ({ lower, upper: lower + 1, count: 200 })),
    ...[22, 23].map((lower) => ({ lower, upper: lower + 1, count: 20 })),
    { lower: 39, upper: 40, count: 3 },
  ],
};

function setup(answer: string, stats: { histogram?: unknown; commonValues?: unknown } = { histogram }) {
  const created: Array<{ type: string; title: string; data: unknown }> = [];
  const items = {
    list: jest.fn(async () => [
      {
        id: BUILDINGS,
        title: 'Buildings',
        data: {
          layers: [
            {
              id: 'buildings',
              geometryType: 'polygon',
              fields: [
                { name: 'name', type: 'string' },
                { name: 'height', type: 'number' },
              ],
            },
          ],
        },
      },
    ]),
    create: jest.fn(async (_u: unknown, input: { type: string; title: string; data: unknown }) => {
      created.push(input);
      return { id: `new-${created.length}` };
    }),
    update: jest.fn(async () => ({})),
    remove: jest.fn(async () => undefined),
  };
  const complete = jest.fn(async (..._a: unknown[]) => answer);
  const client = {
    complete,
    completeDetailed: async (...a: unknown[]) => ({ text: await complete(...a), truncated: false }),
  };
  const quota = { consume: jest.fn(async () => undefined) };
  const config = { loadUsable: jest.fn(async () => ({})) };
  const layerStats = {
    histogram: jest.fn(async () => stats.histogram ?? null),
    commonValues: jest.fn(async () => stats.commonValues ?? null),
  };
  const service = new AiBuildService(
    items as never,
    config as never,
    client as never,
    quota as never,
    layerStats as never,
  );
  const user = { id: 'u', orgId: 'o', orgRole: 'admin', capabilities: new Set(['can_publish_items']) };
  return { service, user, created, items, client, layerStats };
}

describe('AI build, the Elkins prompt', () => {
  it('gives height classes, a 3D map with extrusion and an app with What\'s Here', async () => {
    const { service, user, created } = setup(RECORDED_ANSWER);
    const result = await service.build(
      user as never,
      'Create a 3d map of buildings in Elkins and color them into classes based on their height. Also create an app that uses this map and allows users to search what else is around a building.',
    );

    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.pitch).toBe(60);
    const layer = map.layers[0]!;
    expect(layer.renderer.kind).toBe('class-breaks');
    if (layer.renderer.kind !== 'class-breaks') throw new Error('unreachable');
    // Natural breaks sit in the gaps between the three groups of heights.
    expect(layer.renderer.field).toBe('height');
    expect(layer.renderer.stops).toEqual([8, 22, 39]);
    expect(layer.renderer.colors).toHaveLength(layer.renderer.stops.length + 1);
    expect(layer.style.polygon.extrusion).toEqual({
      enabled: true,
      heightField: 'height',
      heightMultiplier: 1,
    });

    const app = created.find((item) => item.type === 'web_app')!.data as WebAppData;
    expect(app.template).toBe('custom');
    const custom = (app.config as { custom: CustomAppData }).custom;
    const kinds = custom.pages[0]!.widgets.map((widget) => widget.kind);
    expect(kinds).toEqual(expect.arrayContaining(['map', 'whats-here', 'search', 'legend']));
    expect(custom.sources?.[0]?.layer).toEqual({ dataLayerId: BUILDINGS, layerKey: 'buildings' });

    expect(result.notDone).toEqual([
      { source: 'model', text: 'Show shadows for the time of day: shadows are not a map setting.' },
    ]);
  });

  it('measures the breaks from the layer the caller reads, not from the model', async () => {
    const { service, user, layerStats } = setup(RECORDED_ANSWER);
    await service.build(user as never, 'Elkins buildings by height');
    expect(layerStats.histogram).toHaveBeenCalledWith(user, BUILDINGS, 'buildings', 'height');
  });

  it('tells the model what it can and cannot set', () => {
    const { system, user } = renderBuildPrompt(catalog, 'x');
    for (const word of [
      'class-breaks',
      'unique-values',
      'extrusion',
      'pitch',
      'whats-here',
      'basemap-gallery',
      'notDone',
      'WHAT YOU CANNOT DO',
    ]) {
      expect(system).toContain(word);
    }
    expect(user).toContain('height:number');
  });

  it('says so when a request cannot be styled, and still builds', async () => {
    const { service, user, created } = setup(RECORDED_ANSWER, { histogram: null });
    const result = await service.build(user as never, 'Elkins buildings by height');
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.renderer).toEqual({ kind: 'simple' });
    expect(result.notDone.map((note) => note.text).join(' ')).toMatch(/values could not be read/);
  });

  it('says so when the numbers do not vary', async () => {
    const { service, user, created } = setup(RECORDED_ANSWER, {
      histogram: { min: 5, max: 5, bins: [] },
    });
    const result = await service.build(user as never, 'Elkins buildings by height');
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.renderer).toEqual({ kind: 'simple' });
    expect(result.notDone.map((note) => note.text).join(' ')).toMatch(/do not vary/);
  });

  it('says so when the data supports fewer classes than asked', async () => {
    const { service, user } = setup(RECORDED_ANSWER, {
      histogram: {
        min: 1,
        max: 20,
        bins: [
          { lower: 1, upper: 2, count: 50 },
          { lower: 19, upper: 20, count: 50 },
        ],
      },
    });
    const result = await service.build(user as never, 'Elkins buildings by height');
    expect(result.notDone.map((note) => note.text).join(' ')).toMatch(/asked for 4 classes, the data supports 2/);
  });

  it('does not measure a layer it created empty, and says to style it later', async () => {
    const answer = JSON.stringify({
      layers: [
        {
          ref: 'lots',
          title: 'Lots',
          geometry: 'polygon',
          fields: [{ name: 'acres', label: 'Acres', type: 'number' }],
        },
      ],
      map: {
        title: 'Lots',
        layers: [{ ref: 'lots', renderer: { kind: 'class-breaks', field: 'acres' } }],
      },
    });
    const { service, user, created, layerStats } = setup(answer);
    const result = await service.build(user as never, 'Lots by size');
    expect(layerStats.histogram).not.toHaveBeenCalled();
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.renderer).toEqual({ kind: 'simple' });
    expect(result.notDone.map((note) => note.text).join(' ')).toMatch(/created empty/);
  });

  it('colors by the most common values and says when it cut the list', async () => {
    const answer = JSON.stringify({
      layers: [{ ref: 'buildings', reuseItemId: BUILDINGS }],
      map: {
        title: 'M',
        layers: [{ ref: 'buildings', renderer: { kind: 'unique-values', field: 'name', maxValues: 3 } }],
      },
    });
    const { service, user, created } = setup(answer, {
      commonValues: { values: ['A', 'B', 'C'], truncated: true },
    });
    const result = await service.build(user as never, 'x');
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.renderer).toMatchObject({
      kind: 'unique-values',
      field: 'name',
      categories: [{ value: 'A' }, { value: 'B' }, { value: 'C' }],
    });
    expect(result.notDone.map((note) => note.text).join(' ')).toMatch(/3 most common values/);
  });

  it('keeps one color and says so when the plan names a field the layer does not have', async () => {
    const answer = JSON.stringify({
      layers: [{ ref: 'buildings', reuseItemId: BUILDINGS }],
      map: {
        title: 'M',
        layers: [{ ref: 'buildings', renderer: { kind: 'class-breaks', field: 'storeys' } }],
      },
    });
    const { service, user, created } = setup(answer);
    const result = await service.build(user as never, 'x');
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.renderer).toEqual({ kind: 'simple' });
    expect(result.notDone).toEqual([
      expect.objectContaining({ source: 'server', text: expect.stringContaining('"storeys"') }),
    ]);
  });

  it('uses feet as a height multiplier', async () => {
    const answer = JSON.stringify({
      layers: [{ ref: 'buildings', reuseItemId: BUILDINGS }],
      map: {
        title: 'M',
        layers: [{ ref: 'buildings', extrusion: { field: 'height', unit: 'feet' } }],
      },
    });
    const { service, user, created } = setup(answer);
    await service.build(user as never, 'x');
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.style.polygon.extrusion?.heightMultiplier).toBe(0.3048);
    expect(map.pitch).toBe(55);
  });
});

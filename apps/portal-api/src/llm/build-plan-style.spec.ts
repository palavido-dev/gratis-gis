// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseBuildPlan, UnusablePlanError, type CatalogLayer } from './build-plan';

const buildings: CatalogLayer = {
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Buildings',
  layerKey: 'buildings',
  geometry: 'polygon',
  fields: ['name', 'height', 'use'],
  fieldTypes: { name: 'string', height: 'number', use: 'string' },
};
const hydrants: CatalogLayer = {
  id: '33333333-3333-4333-8333-333333333333',
  title: 'Hydrants',
  layerKey: 'hydrants',
  geometry: 'point',
  fields: ['status', 'flow'],
  fieldTypes: { status: 'string', flow: 'number' },
};
const catalog = [buildings, hydrants];

/** A plan that reuses Buildings, with the map layer and app overridden. */
function plan(mapLayer: Record<string, unknown>, extra: Record<string, unknown> = {}, mapExtra: Record<string, unknown> = {}) {
  return JSON.stringify({
    summary: 's',
    layers: [{ ref: 'buildings', reuseItemId: buildings.id }],
    map: {
      title: 'M',
      center: [-79.85, 38.92],
      zoom: 15,
      layers: [{ ref: 'buildings', color: '#21466e', ...mapLayer }],
      ...mapExtra,
    },
    ...extra,
  });
}

describe('parseBuildPlan: renderers', () => {
  it('reads class breaks with defaults for method, ramp and count', () => {
    const parsed = parseBuildPlan(
      plan({ renderer: { kind: 'class-breaks', field: 'height' } }),
      catalog,
    );
    expect(parsed.map?.layers[0]?.renderer).toEqual({
      kind: 'class-breaks',
      field: 'height',
      classes: 5,
      method: 'natural',
      ramp: 'Viridis',
    });
  });

  it('reads class breaks with every choice made', () => {
    const parsed = parseBuildPlan(
      plan({
        renderer: { kind: 'class-breaks', field: 'height', classes: 7, method: 'quantile', ramp: 'Reds' },
      }),
      catalog,
    );
    expect(parsed.map?.layers[0]?.renderer).toMatchObject({
      classes: 7,
      method: 'quantile',
      ramp: 'Reds',
    });
  });

  it('reads unique values', () => {
    const parsed = parseBuildPlan(
      plan({ renderer: { kind: 'unique-values', field: 'use', maxValues: 6 } }),
      catalog,
    );
    expect(parsed.map?.layers[0]?.renderer).toEqual({
      kind: 'unique-values',
      field: 'use',
      maxValues: 6,
    });
  });

  it('keeps a simple style when none is named', () => {
    const parsed = parseBuildPlan(plan({}), catalog);
    expect(parsed.map?.layers[0]?.renderer).toEqual({ kind: 'simple' });
    expect(parsed.map?.layers[0]?.extrusion).toBeNull();
  });

  it.each([
    ['an unknown field', { kind: 'class-breaks', field: 'storeys' }],
    ['a field that is not a number', { kind: 'class-breaks', field: 'use' }],
    ['a name field typed as text', { kind: 'class-breaks', field: 'name' }],
    ['one class', { kind: 'class-breaks', field: 'height', classes: 1 }],
    ['ten classes', { kind: 'class-breaks', field: 'height', classes: 10 }],
    ['classes that are not a number', { kind: 'class-breaks', field: 'height', classes: 'five' }],
    ['an unknown method', { kind: 'class-breaks', field: 'height', method: 'jenks-ish' }],
    ['an unknown ramp', { kind: 'class-breaks', field: 'height', ramp: 'Rainbow' }],
    ['an inherited ramp name', { kind: 'class-breaks', field: 'height', ramp: 'constructor' }],
    ['an unknown renderer kind', { kind: 'heatmap', field: 'height' }],
    ['unique values on an unknown field', { kind: 'unique-values', field: 'owner' }],
    ['too many unique values', { kind: 'unique-values', field: 'use', maxValues: 40 }],
    ['a renderer that is not an object', 'class-breaks'],
  ])('leaves out %s, with a note, and keeps one color', (_label, renderer) => {
    const parsed = parseBuildPlan(plan({ renderer }), catalog);
    expect(parsed.map?.layers[0]?.renderer).toEqual({ kind: 'simple' });
    expect(parsed.notDone).toEqual([
      expect.objectContaining({ source: 'server', text: expect.stringContaining('left out') }),
    ]);
  });

  it('checks fields on a layer the plan creates, by its own field types', () => {
    const own = (renderer: unknown) =>
      JSON.stringify({
        layers: [
          {
            ref: 'lots',
            title: 'Lots',
            geometry: 'polygon',
            fields: [
              { name: 'acres', label: 'Acres', type: 'number' },
              { name: 'owner', label: 'Owner', type: 'string' },
            ],
          },
        ],
        map: { title: 'M', layers: [{ ref: 'lots', renderer }] },
      });
    expect(
      parseBuildPlan(own({ kind: 'class-breaks', field: 'acres' }), []).map?.layers[0]?.renderer.kind,
    ).toBe('class-breaks');
    const bad = parseBuildPlan(own({ kind: 'class-breaks', field: 'owner' }), []);
    expect(bad.map?.layers[0]?.renderer.kind).toBe('simple');
    expect(bad.notDone[0]?.text).toMatch(/not a number/);
  });

  it('cannot class by a field of a catalog layer whose types are unknown', () => {
    const untyped: CatalogLayer = { ...buildings, fieldTypes: undefined as never };
    delete (untyped as { fieldTypes?: unknown }).fieldTypes;
    const parsed = parseBuildPlan(plan({ renderer: { kind: 'class-breaks', field: 'height' } }), [
      untyped,
    ]);
    expect(parsed.map?.layers[0]?.renderer.kind).toBe('simple');
    expect(parsed.notDone[0]?.text).toMatch(/not a number/);
  });
});

describe('parseBuildPlan: 3D', () => {
  it('raises a polygon layer by a number field and tilts the map', () => {
    const parsed = parseBuildPlan(
      plan({ extrusion: { field: 'height', unit: 'feet' } }),
      catalog,
    );
    expect(parsed.map?.layers[0]?.extrusion).toEqual({ field: 'height', unit: 'feet' });
    expect(parsed.map?.pitch).toBe(55);
    expect(parsed.map?.bearing).toBe(0);
  });

  it('defaults the height unit to meters and keeps a pitch the plan gives', () => {
    const parsed = parseBuildPlan(
      plan({ extrusion: { field: 'height' } }, {}, { pitch: 70, bearing: -30 }),
      catalog,
    );
    expect(parsed.map?.layers[0]?.extrusion?.unit).toBe('meters');
    expect(parsed.map?.pitch).toBe(70);
    expect(parsed.map?.bearing).toBe(-30);
  });

  it('leaves a flat map flat', () => {
    expect(parseBuildPlan(plan({}), catalog).map?.pitch).toBe(0);
  });

  it.each([
    ['an unknown field', { field: 'storeys' }],
    ['a field that is not a number', { field: 'use' }],
    ['an unknown unit', { field: 'height', unit: 'furlongs' }],
    ['an extrusion that is not an object', 'height'],
  ])('leaves out 3D with %s, with a note', (_label, extrusion) => {
    const parsed = parseBuildPlan(plan({ extrusion }), catalog);
    expect(parsed.map?.layers[0]?.extrusion).toBeNull();
    expect(parsed.map?.pitch).toBe(0);
    expect(parsed.notDone[0]?.source).toBe('server');
  });

  it('leaves out 3D on a point layer', () => {
    const raw = JSON.stringify({
      layers: [{ ref: 'hydrants', reuseItemId: hydrants.id }],
      map: { title: 'M', layers: [{ ref: 'hydrants', extrusion: { field: 'flow' } }] },
    });
    const parsed = parseBuildPlan(raw, catalog);
    expect(parsed.map?.layers[0]?.extrusion).toBeNull();
    expect(parsed.notDone[0]?.text).toMatch(/only polygon/);
  });

  it.each([
    ['pitch', { pitch: 120 }],
    ['pitch', { pitch: -5 }],
    ['pitch', { pitch: 'steep' }],
    ['bearing', { bearing: 400 }],
  ])('flat-lines a bad %s, with a note', (_label, mapExtra) => {
    const parsed = parseBuildPlan(plan({}, {}, mapExtra), catalog);
    expect(parsed.map?.pitch).toBe(0);
    expect(parsed.map?.bearing).toBe(0);
    expect(parsed.notDone[0]?.source).toBe('server');
  });
});

describe('parseBuildPlan: app widgets and "could not do"', () => {
  it('reads app widgets from the fixed list, once each', () => {
    const parsed = parseBuildPlan(
      plan({}, { app: { title: 'A', widgets: ['whats-here', 'legend', 'whats-here', 'search'] } }),
      catalog,
    );
    expect(parsed.app?.widgets).toEqual([
      { kind: 'whats-here' },
      { kind: 'legend' },
      { kind: 'search' },
    ]);
  });

  it('gives an app with no widgets an empty list, the plain viewer', () => {
    expect(parseBuildPlan(plan({}, { app: { title: 'A' } }), catalog).app?.widgets).toEqual([]);
  });

  it.each([
    ['an unknown widget', ['whats-here', 'weather'], [{ kind: 'whats-here' }]],
    ['a widget that is not text', [42], []],
    ['widgets that are not a list', 'whats-here', []],
  ])('leaves out %s, with a note', (_label, widgets, kept) => {
    const parsed = parseBuildPlan(plan({}, { app: { title: 'A', widgets } }), catalog);
    expect(parsed.app?.widgets).toEqual(kept);
    expect(parsed.notDone[0]?.source).toBe('server');
  });

  it('reads a widget given as an object, and lets a table name its layer', () => {
    const parsed = parseBuildPlan(
      plan({}, { app: { title: 'A', widgets: [{ kind: 'attribute-table', layerRef: 'buildings' }, { kind: 'legend', layerRef: 'buildings' }] } }),
      catalog,
    );
    expect(parsed.app?.widgets).toEqual([
      { kind: 'attribute-table', layerRef: 'buildings' },
      { kind: 'legend' },
    ]);
  });

  it('ignores a table layer that is not in the plan', () => {
    const parsed = parseBuildPlan(
      plan({}, { app: { title: 'A', widgets: [{ kind: 'attribute-table', layerRef: 'nope' }] } }),
      catalog,
    );
    expect(parsed.app?.widgets).toEqual([{ kind: 'attribute-table' }]);
  });

  it('says so when measure cannot sit beside What\'s Here, and drops it', () => {
    const parsed = parseBuildPlan(
      plan({}, { app: { title: 'A', widgets: ['whats-here', 'measure'] } }),
      catalog,
    );
    expect(parsed.app?.widgets).toEqual([{ kind: 'whats-here' }]);
    expect(parsed.notDone.map((note) => note.text).join(' ')).toMatch(/measure/i);
  });

  it('keeps measure in a plain viewer', () => {
    const parsed = parseBuildPlan(
      plan({}, { app: { title: 'A', widgets: ['measure', 'print'] } }),
      catalog,
    );
    expect(parsed.app?.widgets).toEqual([{ kind: 'measure' }, { kind: 'print' }]);
    expect(parsed.notDone).toEqual([]);
  });

  it('carries what the model says it could not do, bounded', () => {
    const many = Array.from({ length: 30 }, (_, i) => `Thing ${i}`);
    const parsed = parseBuildPlan(
      plan({}, { notDone: ['Color the roads by speed limit', '', 7, ...many] }),
      catalog,
    );
    expect(parsed.notDone[0]).toEqual({ source: 'model', text: 'Color the roads by speed limit' });
    expect(parsed.notDone.length).toBeLessThanOrEqual(10);
    expect(parsed.notDone.map((note) => note.text)).not.toContain('');
  });

  it('has an empty list when nothing was left out', () => {
    expect(parseBuildPlan(plan({}), catalog).notDone).toEqual([]);
  });
});

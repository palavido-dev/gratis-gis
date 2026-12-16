// SPDX-License-Identifier: AGPL-3.0-or-later
import { parseBuildPlan, UnusablePlanError, type CatalogLayer } from './build-plan';

const catalog: CatalogLayer[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Hydrants',
    layerKey: 'hydrants',
    geometry: 'point',
    fields: ['status'],
  },
];

describe('parseBuildPlan', () => {
  it('reuses a catalog layer and styles a map and a viewer app', () => {
    const plan = parseBuildPlan(
      JSON.stringify({
        summary: 'A hydrant map.',
        layers: [
          {
            ref: 'hydrants',
            reuseItemId: catalog[0]!.id,
            title: 'Ignored',
          },
        ],
        map: {
          title: 'Hydrant map',
          center: [-79.8, 38.9],
          zoom: 13,
          layers: [{ ref: 'hydrants', color: '#c2410c' }],
        },
        app: { title: 'Hydrant viewer' },
      }),
      catalog,
    );
    expect(plan.layers[0]?.reuse?.itemId).toBe(catalog[0]!.id);
    expect(plan.map?.layers[0]?.color).toBe('#c2410c');
    expect(plan.app?.title).toBe('Hydrant viewer');
  });

  it('creates a new layer and drops a reuse id the caller cannot see', () => {
    expect(() =>
      parseBuildPlan(
        JSON.stringify({
          layers: [{ ref: 'x', reuseItemId: 'not-a-real-layer', title: 'Nope', geometry: 'point' }],
        }),
        catalog,
      ),
    ).toThrow(UnusablePlanError);
  });

  it('accepts a fenced plan and normalizes a field name', () => {
    const plan = parseBuildPlan(
      '```json\n{"summary":"Parks","layers":[{"ref":"parks","title":"Parks","geometry":"polygon","fields":[{"name":"Name!","label":"Name","type":"string"},{"name":"acres","label":"Acres","type":"number"}]}],"form":{"title":"Park note","layerRef":"parks","questions":[{"id":"note","type":"text","label":"Note","required":true}]}}\n```',
      [],
    );
    expect(plan.layers[0]?.fields.map((field) => field.name)).toEqual(['name', 'acres']);
    expect(plan.form?.questions[0]?.required).toBe(true);
  });

  it('refuses a plan with nothing to create', () => {
    expect(() => parseBuildPlan('{"summary":"hi"}', [])).toThrow(UnusablePlanError);
  });
});

describe('extractJsonObject repair', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { extractJsonObject } = require('./build-plan') as typeof import('./build-plan');

  it('reads JSON wrapped in prose and fences', () => {
    expect(extractJsonObject('Sure!\n```json\n{"a":1}\n```\nDone.')).toEqual({ a: 1 });
  });

  it('repairs trailing commas and comment lines', () => {
    expect(extractJsonObject('{"a":[1,2,],\n// note\n"b":2,}')).toEqual({ a: [1, 2], b: 2 });
  });

  it('leaves commas and braces inside strings alone while repairing', () => {
    expect(extractJsonObject('{"a":"x, }","b":"y, ]",}')).toEqual({ a: 'x, }', b: 'y, ]' });
  });

  it('refuses to repair an oversized reply', () => {
    expect(() => extractJsonObject('{"a":[' + '1,'.repeat(150_000) + ',]}')).toThrow(/too large|valid JSON/);
  });

  it('refuses a cut-off reply with a clear message', () => {
    expect(() => extractJsonObject('{"layers":[{"ref":"a","title":"x')).toThrow(UnusablePlanError);
    expect(() => extractJsonObject('{"layers":[{"ref":"a"},{"ref":"b"')).toThrow(/smaller plan/);
  });
});

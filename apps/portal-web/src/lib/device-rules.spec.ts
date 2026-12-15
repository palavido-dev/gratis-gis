// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField, LayerRule } from '@gratis-gis/shared-types';
import { deviceRulesOf, pickListNamesFor, pickListsNamed, runDeviceRules } from './device-rules';

const species = {
  title: 'Species',
  data: {
    version: 3 as const,
    columns: [{ key: 'common_name', label: 'Common name' }],
    entries: [
      { code: 'QUAG', label: 'Quercus agrifolia', values: { common_name: 'Coast live oak' } },
      { code: 'PLRA', label: 'Platanus racemosa', values: { common_name: 'Western sycamore' } },
    ],
  },
};
const fields = [
  { name: 'species', label: 'Species', type: 'string', nullable: true },
  { name: 'common', label: 'Common', type: 'string', nullable: true },
] as unknown as FeatureField[];
const fill: LayerRule = {
  id: 'f',
  name: 'Fill common',
  kind: 'calculate',
  field: 'common',
  trigger: 'both',
  expression: "lookup(layer('Species'), 'code', {{species}}, 'common_name')",
  overwrite: 'empty',
  enabled: true,
};
const check: LayerRule = {
  id: 'c',
  name: 'Species needed',
  kind: 'constraint',
  trigger: 'both',
  expression: '{{species}} != ""',
  message: 'Pick a species',
  severity: 'block',
  enabled: true,
};

describe('device rules', () => {
  it('finds the pick lists a rule reads, leaving link rules alone', () => {
    expect(pickListNamesFor([fill, { ...fill, id: 'l', kind: 'link', source: 'Parks' }])).toEqual(['Species']);
    expect(deviceRulesOf([fill, { ...fill, enabled: false }])).toHaveLength(1);
  });
  it('fills the common name offline from the cached pick list', () => {
    const out = runDeviceRules({
      rules: [fill],
      fields,
      properties: { species: 'QUAG' },
      operation: 'create',
      sources: pickListsNamed(['Species'], [species]),
    });
    expect(out.properties.common).toBe('Coast live oak');
  });
  it('leaves a value the person typed when the rule is fill-if-empty', () => {
    const out = runDeviceRules({
      rules: [fill],
      fields,
      properties: { species: 'QUAG', common: 'Mine' },
      operation: 'create',
      sources: pickListsNamed(['Species'], [species]),
    });
    expect(out.properties.common).toBe('Mine');
  });
  it('does not guess between two lists with one title', () => {
    expect(pickListsNamed(['Species'], [species, species])).toEqual([]);
  });
  it('reports a blocking check', () => {
    const out = runDeviceRules({
      rules: [check],
      fields,
      properties: { species: '' },
      operation: 'create',
      sources: [],
    });
    expect(out.blocked).toEqual(['Pick a species']);
  });
});

describe('live fill', () => {
  const src = pickListsNamed(['Species'], [species]);
  it('fills the common name as soon as a species is picked', async () => {
    const { liveFill } = await import('./device-rules');
    const out = liveFill({ rules: [fill], fields, record: { species: 'PLRA' }, sources: src });
    expect(out.common).toBe('Western sycamore');
  });
  it('returns the same object when nothing changes', async () => {
    const { liveFill } = await import('./device-rules');
    const rec = { species: 'QUAG', common: 'Coast live oak' };
    expect(liveFill({ rules: [fill], fields, record: rec, sources: src })).toBe(rec);
    const none = { species: '' };
    expect(liveFill({ rules: [fill], fields, record: none, sources: src })).toBe(none);
  });
  it('leaves checks to the save', async () => {
    const { liveFill } = await import('./device-rules');
    const rec = { species: '' };
    expect(liveFill({ rules: [check], fields, record: rec, sources: [] })).toBe(rec);
  });
});

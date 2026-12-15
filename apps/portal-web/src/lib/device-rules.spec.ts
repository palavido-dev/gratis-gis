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

describe('live fill re-pick', () => {
  const src = pickListsNamed(['Species'], [species]);
  it('refills when the species changes, but not over a value the person typed', async () => {
    const { liveFill } = await import('./device-rules');
    const written: Record<string, unknown> = {};
    const a = liveFill({ rules: [fill], fields, record: { species: 'QUAG' }, sources: src, lastWritten: written });
    expect(a.common).toBe('Coast live oak');
    const b = liveFill({ rules: [fill], fields, record: { ...a, species: 'PLRA' }, sources: src, lastWritten: written });
    expect(b.common).toBe('Western sycamore');
    const typed = liveFill({ rules: [fill], fields, record: { ...b, common: 'My name', species: 'QUAG' }, sources: src, lastWritten: written });
    expect(typed.common).toBe('My name');
  });
  it('clears a filled value when the pick no longer matches', async () => {
    const { liveFill } = await import('./device-rules');
    const written: Record<string, unknown> = {};
    const a = liveFill({ rules: [fill], fields, record: { species: 'QUAG' }, sources: src, lastWritten: written });
    const b = liveFill({ rules: [fill], fields, record: { ...a, species: 'ZZZZ' }, sources: src, lastWritten: written });
    expect(b.common ?? '').toBe('');
  });
});

describe('ruleListKey', () => {
  it('keeps two layers that use one name apart, ignoring case in the name', async () => {
    const { ruleListKey } = await import('./device-rules');
    expect(ruleListKey('D1', 'a', 'Species')).not.toBe(ruleListKey('D1', 'b', 'Species'));
    expect(ruleListKey('D1', 'a', 'Species')).toBe(ruleListKey('D1', 'a', 'species'));
  });
});

describe('reassignRuleKey', () => {
  const rows = [
    { pickListItemId: 'A', ruleKeys: ['d|l|species', 'd|l|other'] },
    { pickListItemId: 'B', ruleKeys: [] as string[] },
  ];
  it('moves a key to its new list and off the old one', async () => {
    const { reassignRuleKey } = await import('./device-rules');
    const out = reassignRuleKey(rows, 'd|l|species', 'B');
    expect(out.get('A')).toEqual(['d|l|other']);
    expect(out.get('B')).toEqual(['d|l|species']);
  });
  it('removes a key everywhere when the server resolves no list', async () => {
    const { reassignRuleKey } = await import('./device-rules');
    const out = reassignRuleKey(rows, 'd|l|species', null);
    expect(out.get('A')).toEqual(['d|l|other']);
    expect(out.has('B')).toBe(false);
  });
  it('changes nothing when the owner already has it', async () => {
    const { reassignRuleKey } = await import('./device-rules');
    expect(reassignRuleKey(rows, 'd|l|species', 'A').size).toBe(0);
  });
});

describe('runDeviceRules time zone', () => {
  it('fills today() in the zone it is given', () => {
    const rule = { id: 'd', kind: 'calculate', field: 'visited', trigger: 'create', expression: 'today()' } as never;
    const fields = [{ name: 'visited', type: 'date', label: 'visited', nullable: true }] as never;
    const real = Date.now;
    Date.now = () => Date.parse('2026-12-15T05:00:00Z');
    try {
      const utc = runDeviceRules({ rules: [rule], fields, properties: {}, operation: 'create', sources: [] });
      const la = runDeviceRules({ rules: [rule], fields, properties: {}, operation: 'create', sources: [], timeZone: 'America/Los_Angeles' });
      expect(utc.properties.visited).toBe('2026-12-15');
      expect(la.properties.visited).toBe('2026-12-14');
    } finally {
      Date.now = real;
    }
  });
});

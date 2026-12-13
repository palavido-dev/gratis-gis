// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField } from './data-layer';
import { applyLayerRules, validateLayerRules, type LayerRule, type RuleSource } from './layer-rules';

const f = (name: string, type: FeatureField['type'] = 'string'): FeatureField => ({
  name,
  type,
  label: name,
  nullable: true,
});
const fields = [f('species'), f('common_name'), f('dbh', 'number'), f('condition'), f('note')];
const species: RuleSource = {
  name: 'Species',
  fields: [
    { name: 'code', type: 'string' },
    { name: 'common_name', type: 'string' },
  ],
  rows: [
    { code: 'ACRU', common_name: 'Red maple' },
    { code: 'QUAL', common_name: 'White oak' },
  ],
};
const fill: LayerRule = {
  id: 'r1',
  kind: 'calculate',
  field: 'common_name',
  trigger: 'both',
  expression: "lookup(layer('Species'), 'code', {{species}}, 'common_name')",
};
const big: LayerRule = {
  id: 'r2',
  kind: 'constraint',
  trigger: 'both',
  expression: "{{condition}} != 'Dead' or {{dbh}} < 60",
  message: 'A dead tree cannot be 60 inches or more across',
};

describe('validateLayerRules', () => {
  it('accepts good rules', () => {
    expect(validateLayerRules([fill, big], fields, [species])).toEqual([]);
  });
  it('reports a missing target, a missing source and a non-boolean constraint', () => {
    const msgs = validateLayerRules(
      [
        { ...fill, field: 'nope' },
        { ...fill, id: 'x', expression: "lookup(layer('Nope'), 'code', {{species}}, 'a')" },
        { ...big, id: 'y', expression: '{{dbh}} + 1' },
        { ...big, id: 'z', message: '' },
      ],
      fields,
      [species],
    ).map((i) => i.ruleId);
    expect(msgs).toEqual(expect.arrayContaining(['r1', 'x', 'y', 'z']));
  });
  it('refuses two rules on one field and a cycle', () => {
    const a: LayerRule = { id: 'a', kind: 'calculate', field: 'note', trigger: 'both', expression: '{{condition}}' };
    const b: LayerRule = { id: 'b', kind: 'calculate', field: 'condition', trigger: 'both', expression: '{{note}}' };
    expect(validateLayerRules([a, { ...a, id: 'a2' }], fields).length).toBeGreaterThan(0);
    expect(validateLayerRules([a, b], fields).some((i) => /depends on itself/.test(i.message))).toBe(true);
  });
});

describe('applyLayerRules', () => {
  const base = { rules: [fill, big], fields, sources: [species] };
  it('fills the common name from the table', () => {
    const r = applyLayerRules({ ...base, operation: 'create', properties: { species: 'ACRU' } });
    expect(r.properties.common_name).toBe('Red maple');
    expect(r.changed).toEqual(['common_name']);
    expect(r.failures).toEqual([]);
  });
  it('keeps a typed value unless the rule always recalculates', () => {
    const typed = { species: 'ACRU', common_name: 'Swamp maple' };
    expect(applyLayerRules({ ...base, operation: 'create', properties: typed }).properties.common_name).toBe('Swamp maple');
    const always = applyLayerRules({
      ...base,
      rules: [{ ...fill, overwrite: 'always' }],
      operation: 'create',
      properties: typed,
    });
    expect(always.properties.common_name).toBe('Red maple');
  });
  it('does not touch the input and clears an unknown code to null', () => {
    const input = { species: 'ZZZZ', common_name: undefined };
    const r = applyLayerRules({ ...base, operation: 'create', properties: input });
    expect(input).toEqual({ species: 'ZZZZ', common_name: undefined });
    expect(r.properties.common_name ?? null).toBeNull();
  });
  it('fails a block constraint with its message', () => {
    const r = applyLayerRules({ ...base, operation: 'create', properties: { condition: 'Dead', dbh: 70 } });
    expect(r.failures).toEqual([{ ruleId: 'r2', message: big.message, severity: 'block' }]);
    expect(applyLayerRules({ ...base, operation: 'create', properties: { condition: 'Good', dbh: 70 } }).failures).toEqual([]);
  });
  it('skips a rule whose source is not on the device', () => {
    const r = applyLayerRules({ ...base, sources: [], operation: 'create', properties: { species: 'ACRU' } });
    expect(r.skipped).toContainEqual({ ruleId: 'r1', reason: 'missing-source' });
    expect(r.properties.common_name).toBeUndefined();
  });
  it('on update runs only rules that read a changed field', () => {
    const r = applyLayerRules({
      ...base,
      operation: 'update',
      changedFields: ['note'],
      properties: { species: 'ACRU' },
    });
    expect(r.changed).toEqual([]);
    const r2 = applyLayerRules({
      ...base,
      operation: 'update',
      changedFields: ['species'],
      properties: { species: 'QUAL', common_name: null },
    });
    expect(r2.properties.common_name).toBe('White oak');
  });
  it('runs calculations in dependency order', () => {
    const a: LayerRule = { id: 'a', kind: 'calculate', field: 'note', trigger: 'both', expression: "concat({{common_name}}, '!')" };
    const r = applyLayerRules({ rules: [a, fill], fields, sources: [species], operation: 'create', properties: { species: 'QUAL' } });
    expect(r.properties.note).toBe('White oak!');
  });
});

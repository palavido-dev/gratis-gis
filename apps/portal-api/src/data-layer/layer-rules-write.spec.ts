// SPDX-License-Identifier: AGPL-3.0-or-later
import { UnprocessableEntityException } from '@nestjs/common';
import type { FeatureField, LayerRule, RuleSource } from '@gratis-gis/shared-types';
import { applyRulesToWrite } from './layer-rules-write.js';

const f = (name: string, type: FeatureField['type'] = 'string'): FeatureField => ({ name, type, label: name, nullable: true });
const fields = [f('species'), f('common_name'), f('dbh', 'number'), f('condition')];
const species: RuleSource = {
  name: 'Species',
  fields: [
    { name: 'code', type: 'string' },
    { name: 'common_name', type: 'string' },
  ],
  rows: [{ code: 'ACRU', common_name: 'Red maple' }],
};
const fill: LayerRule = {
  id: 'fill', kind: 'calculate', field: 'common_name', trigger: 'both',
  expression: "lookup(layer('Species'), 'code', {{species}}, 'common_name')",
};
const big: LayerRule = {
  id: 'big', kind: 'constraint', trigger: 'both',
  expression: "{{condition}} != 'Dead' or coalesce({{dbh}}, 0) < 60", message: 'Too big for a dead tree',
};

describe('applyRulesToWrite', () => {
  const base = { fields, sources: [species] };
  it('does nothing without rules', () => {
    const props = { species: 'ACRU' };
    expect(applyRulesToWrite({ ...base, rules: [], mode: 'create', properties: props }).properties).toBe(props);
  });
  it('fills a lookup on create and leaves the input alone', () => {
    const props = { species: 'ACRU' };
    const r = applyRulesToWrite({ ...base, rules: [fill], mode: 'create', properties: props });
    expect(r.properties).toEqual({ species: 'ACRU', common_name: 'Red maple' });
    expect(props).toEqual({ species: 'ACRU' });
  });
  it('refuses a failing block constraint with 422 and the rule message', () => {
    expect.assertions(3);
    try {
      applyRulesToWrite({ ...base, rules: [big], mode: 'create', properties: { condition: 'Dead', dbh: 70 }, rowLabel: 'Row 3: ' });
    } catch (e) {
      expect(e).toBeInstanceOf(UnprocessableEntityException);
      const body = (e as UnprocessableEntityException).getResponse() as Record<string, unknown>;
      expect(body.code).toBe('RULE_CONSTRAINT');
      expect(body.message).toBe('Row 3: Too big for a dead tree');
    }
  });
  it('lets a warn constraint through and reports it', () => {
    const r = applyRulesToWrite({
      ...base, rules: [{ ...big, severity: 'warn' }], mode: 'create', properties: { condition: 'Dead', dbh: 70 },
    });
    expect(r.warnings).toHaveLength(1);
  });
  it('on an edit merges over the stored row and adds only what a rule changed', () => {
    const r = applyRulesToWrite({
      ...base, rules: [fill], mode: 'patch',
      existing: { species: 'ZZZZ', common_name: null, dbh: 5 },
      properties: { species: 'ACRU' },
    });
    expect(r.properties).toEqual({ species: 'ACRU', common_name: 'Red maple' });
  });
  it('on an edit does not run a rule whose inputs did not change', () => {
    const r = applyRulesToWrite({
      ...base, rules: [fill], mode: 'patch',
      existing: { species: 'ACRU', common_name: null }, properties: { dbh: 3 },
    });
    expect(r.properties).toEqual({ dbh: 3 });
  });
});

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
  it('fails closed when a constraint reads a source the server does not have', () => {
    const needsSpecies: LayerRule = {
      id: 'sp', kind: 'constraint', trigger: 'both', message: 'Unknown species',
      expression: "not is_empty(lookup(layer('Species'), 'code', {{species}}, 'common_name'))",
    };
    expect.assertions(3);
    try {
      applyRulesToWrite({ fields, sources: [], rules: [needsSpecies], mode: 'create', properties: { species: 'ACRU' } });
    } catch (e) {
      expect(e).toBeInstanceOf(UnprocessableEntityException);
      const body = (e as UnprocessableEntityException).getResponse() as Record<string, unknown>;
      expect(body.code).toBe('RULE_CONSTRAINT');
      expect(body.message).toContain('could not be checked');
    }
  });
  it('does not refuse an edit that touches nothing the constraint reads', () => {
    const needsSpecies: LayerRule = {
      id: 'sp', kind: 'constraint', trigger: 'both', message: 'Unknown species',
      expression: "not is_empty(lookup(layer('Species'), 'code', {{species}}, 'common_name'))",
    };
    const r = applyRulesToWrite({
      fields, sources: [], rules: [needsSpecies], mode: 'patch', existing: { species: 'ACRU' }, properties: { dbh: 12 },
    });
    expect(r.properties).toEqual({ dbh: 12 });
  });
  it('names the missing source in the refusal', () => {
    const needsSpecies: LayerRule = {
      id: 'sp', kind: 'constraint', trigger: 'both', message: 'Unknown species',
      expression: "not is_empty(lookup(layer('Species'), 'code', {{species}}, 'common_name'))",
    };
    expect(() =>
      applyRulesToWrite({ fields, sources: [], rules: [needsSpecies], mode: 'patch', existing: {}, properties: { species: 'X' } }),
    ).toThrow(/"Species" could not be found/);
  });
  it('fills today() in the zone it is given', () => {
    const day: LayerRule = { id: 'd', kind: 'calculate', field: 'visited', trigger: 'create', expression: 'today()' };
    const withDate = [...fields, f('visited', 'date')];
    const nowMs = Date.parse('2026-12-15T05:00:00Z');
    const utc = applyRulesToWrite({ fields: withDate, sources: [], rules: [day], mode: 'create', properties: {}, nowMs });
    const pacific = applyRulesToWrite({ fields: withDate, sources: [], rules: [day], mode: 'create', properties: {}, nowMs, timeZone: 'America/Los_Angeles' });
    expect(utc.properties.visited).toBe('2026-12-15');
    expect(pacific.properties.visited).toBe('2026-12-14');
  });
  it('a warn constraint with a missing source is reported, not blocking', () => {
    const r = applyRulesToWrite({
      fields, sources: [], mode: 'create', properties: { species: 'ACRU' },
      rules: [{ id: 'sp', kind: 'constraint', trigger: 'both', severity: 'warn', expression: "not is_empty(lookup(layer('Species'), 'code', {{species}}, 'common_name'))" }],
    });
    expect(r.warnings).toHaveLength(1);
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

describe('a link rule with no single match on a required field', () => {
  const fields = [{ name: 'park', type: 'string', nullable: false }] as never;
  const rule = { id: 'l', kind: 'link', field: 'park', source: 'Parks', keyField: 'gid', labelField: 'name', trigger: 'both', expression: '' } as never;
  const parks = [
    { name: 'Parks', fields: [{ name: 'gid', type: 'string' }, { name: 'name', type: 'string' }], rows: [], features: [] },
  ] as never;
  const point = { type: 'Point', coordinates: [0, 0] };

  it('answers 422 with the candidates so the form can ask', () => {
    let err: { getResponse(): Record<string, unknown> } | undefined;
    try {
      applyRulesToWrite({ rules: [rule], fields, sources: parks, mode: 'create', properties: {}, geometry: point, requiredFields: new Set(['park']) });
    } catch (e) {
      err = e as never;
    }
    const body = err!.getResponse();
    expect(body.code).toBe('RULE_NEEDS_CHOICE');
    expect(Array.isArray(body.needsChoice)).toBe(true);
  });
  it('lets the write through when the field is not required', () => {
    const r = applyRulesToWrite({ rules: [rule], fields, sources: parks, mode: 'create', properties: {}, geometry: point });
    expect(r.needsChoice).toHaveLength(1);
  });
});

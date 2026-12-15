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

describe('applyLayerRules source rows', () => {
  it('maps a source once across calls', () => {
    let reads = 0;
    const counted: RuleSource = {
      name: 'Species',
      fields: species.fields,
      get rows() {
        reads += 1;
        return species.rows;
      },
    };
    for (const code of ['ACRU', 'QUAL', 'ACRU']) {
      const r = applyLayerRules({
        rules: [fill], fields, sources: [counted], operation: 'create', properties: { species: code },
      });
      expect(r.changed).toEqual(['common_name']);
    }
    expect(reads).toBe(1);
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

describe('applyLayerRules: severity, switches, triggers, dates, failing closed', () => {
  const base = { fields, sources: [species] };
  it('a warn constraint fails with severity warn', () => {
    const r = applyLayerRules({
      ...base,
      rules: [{ ...big, severity: 'warn' }],
      operation: 'create',
      properties: { condition: 'Dead', dbh: 70 },
    });
    expect(r.failures).toEqual([{ ruleId: 'r2', message: big.message, severity: 'warn' }]);
  });
  it('a disabled rule does nothing', () => {
    const r = applyLayerRules({
      ...base,
      rules: [{ ...fill, enabled: false }, { ...big, enabled: false }],
      operation: 'create',
      properties: { species: 'ACRU', condition: 'Dead', dbh: 70 },
    });
    expect(r.changed).toEqual([]);
    expect(r.failures).toEqual([]);
  });
  it('create-only and update-only rules respect the operation', () => {
    const rules: LayerRule[] = [{ ...fill, trigger: 'create' }];
    const props = { species: 'ACRU' };
    expect(applyLayerRules({ ...base, rules, operation: 'create', properties: props }).changed).toEqual(['common_name']);
    const upd = applyLayerRules({ ...base, rules, operation: 'update', properties: props });
    expect(upd.changed).toEqual([]);
    expect(upd.skipped).toContainEqual({ ruleId: 'r1', reason: 'not-triggered' });
  });
  it('a date rule uses the clock and zone passed in', () => {
    const d: LayerRule = { id: 'd', kind: 'calculate', field: 'visited', trigger: 'create', expression: 'today()' };
    const r = applyLayerRules({
      rules: [d],
      fields: [...fields, f('visited', 'date')],
      operation: 'create',
      properties: {},
      nowMs: Date.UTC(2026, 11, 13, 23, 30),
      timeZone: 'UTC',
    });
    expect(String(r.properties.visited)).toMatch(/^2026-12-13/);
  });
  it('a constraint that reads a blank fails closed, and is_empty makes it pass', () => {
    const r = applyLayerRules({ ...base, rules: [big], operation: 'create', properties: { condition: 'Dead' } });
    expect(r.failures).toHaveLength(1);
    const ok: LayerRule = { ...big, expression: "{{condition}} != 'Dead' or is_empty({{dbh}}) or {{dbh}} < 60" };
    expect(applyLayerRules({ ...base, rules: [ok], operation: 'create', properties: { condition: 'Dead' } }).failures).toEqual([]);
  });
});

describe('link rules: fill a parent key from the feature a point falls in', () => {
  const sq = (x0: number, y0: number, x1: number, y1: number) => ({
    type: 'Polygon',
    coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
  });
  const parks: RuleSource = {
    name: 'Parks',
    fields: [
      { name: 'gid', type: 'string' },
      { name: 'name', type: 'string' },
    ],
    rows: [],
    features: [
      { id: 'a', properties: { gid: 'p1', name: 'Riverside' }, geometry: sq(0, 0, 2, 2) },
      { id: 'b', properties: { gid: 'p2', name: 'Hilltop' }, geometry: sq(2, 0, 4, 2) },
      { id: 'c', properties: { gid: 'p3', name: 'Overlap' }, geometry: sq(0.5, 0.5, 1, 1) },
    ],
  };
  const amenityFields = [f('park_gid'), f('park_name')];
  const link: LayerRule = {
    id: 'l1',
    kind: 'link',
    field: 'park_gid',
    source: 'Parks',
    keyField: 'gid',
    labelField: 'name',
    copy: { park_name: 'name' },
    trigger: 'both',
    expression: '',
  };
  const run = (geometry: unknown, props: Record<string, unknown> = {}, extra = {}) =>
    applyLayerRules({
      rules: [link],
      fields: amenityFields,
      sources: [parks],
      operation: 'create',
      properties: props,
      geometry,
      ...extra,
    });
  const pt = (x: number, y: number) => ({ type: 'Point', coordinates: [x, y] });

  it('validates the rule against its source', () => {
    expect(validateLayerRules([link], amenityFields, [parks])).toEqual([]);
    const bad = validateLayerRules([{ ...link, keyField: 'nope', source: 'Zoo' }], amenityFields, [parks]);
    expect(bad.length).toBeGreaterThan(0);
    expect(validateLayerRules([link], amenityFields, [{ name: 'Parks', fields: parks.fields, rows: [] }]).length).toBeGreaterThan(0);
  });
  it('fills the key and the copied name when exactly one park contains the point', () => {
    const r = run(pt(1.5, 0.2));
    expect(r.properties).toMatchObject({ park_gid: 'p1', park_name: 'Riverside' });
    expect(r.needsChoice).toEqual([]);
  });
  it('asks when several parks contain the point', () => {
    const r = run(pt(0.7, 0.7));
    expect(r.properties.park_gid).toBeUndefined();
    expect(r.needsChoice).toHaveLength(1);
    expect(r.needsChoice[0]).toMatchObject({ reason: 'several', field: 'park_gid' });
    expect(r.needsChoice[0]!.candidates.map((c) => c.key).sort()).toEqual(['p1', 'p3']);
  });
  it('asks with the nearest parks first when the point is in none', () => {
    const r = run(pt(5, 1));
    expect(r.needsChoice[0]).toMatchObject({ reason: 'none' });
    expect(r.needsChoice[0]!.candidates[0]!.key).toBe('p2');
  });
  it('gives the distance of each nearest parent when the point is in none', () => {
    const c = run(pt(5, 1)).needsChoice[0]!.candidates;
    expect(c[0]!.distanceM).toBeGreaterThan(0);
    expect(c[0]!.distanceM!).toBeLessThanOrEqual(c[1]!.distanceM!);
  });
  it('keeps a stored key that is still one of several parks, refreshing the copied name, with no question', () => {
    const r = run(pt(0.7, 0.7), { park_gid: 'p3', park_name: 'old' }, {
      operation: 'update',
      changedFields: ['geometry'],
      geometryChanged: true,
    });
    expect(r.needsChoice).toEqual([]);
    expect(r.properties).toMatchObject({ park_gid: 'p3', park_name: 'Overlap' });
  });
  it('ignores a parent with a blank key', () => {
    const blank: RuleSource = {
      ...parks,
      features: [...parks.features!, { id: 'z', properties: { gid: '', name: 'Nameless' }, geometry: sq(1.2, 0.1, 1.9, 0.4) }],
    };
    const r = applyLayerRules({ rules: [link], fields: amenityFields, sources: [blank], operation: 'create', properties: {}, geometry: pt(1.5, 0.2) });
    expect(r.properties.park_gid).toBe('p1');
  });
  it('refuses a key whose type does not match the target field', () => {
    const typed: RuleSource = { ...parks, fields: [{ name: 'gid', type: 'number' }, { name: 'name', type: 'string' }] };
    expect(validateLayerRules([link], amenityFields, [typed]).some((i) => /must match/.test(i.message))).toBe(true);
  });
  it('treats a point on a shared boundary as inside both, so it asks', () => {
    expect(run(pt(2, 1)).needsChoice[0]).toMatchObject({ reason: 'several' });
  });
  it('keeps a key already set on create, and asks once when an edit moves the point to another park', () => {
    expect(run(pt(3, 1), { park_gid: 'p1' }).skipped).toContainEqual({ ruleId: 'l1', reason: 'has-value' });
    const moved = run(pt(3, 1), { park_gid: 'p1' }, { operation: 'update', changedFields: ['geometry'], geometryChanged: true });
    expect(moved.needsChoice[0]).toMatchObject({ reason: 'moved' });
    expect(moved.properties.park_gid).toBe('p1');
    const same = run(pt(1.5, 0.2), { park_gid: 'p1' }, { operation: 'update', changedFields: ['geometry'], geometryChanged: true });
    expect(same.needsChoice).toEqual([]);
  });
  it('does not rerun on an update that did not move the shape, and skips with no shape', () => {
    const r = run(pt(1.5, 0.2), {}, { operation: 'update', changedFields: ['name'] });
    expect(r.skipped).toContainEqual({ ruleId: 'l1', reason: 'not-triggered' });
    expect(run(null).skipped).toContainEqual({ ruleId: 'l1', reason: 'no-geometry' });
  });
});

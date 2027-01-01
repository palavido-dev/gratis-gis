// SPDX-License-Identifier: AGPL-3.0-or-later
import { validateFeatureProperties, type FeatureField } from '@gratis-gis/shared-types';
import {
  builtListCodes,
  fieldProblem,
  outsideValues,
  planOutsideFixes,
  withPickListEntries,
  mergeMapping,
  PICK_LIST_HARD_LIMIT,
  pickListValues,
  planPickList,
  planProblem,
  withFieldPickList,
} from './pick-list-from-values.js';

const rows = [
  { value: 'Oak', count: 5 },
  { value: 'oak', count: 2 },
  { value: ' Oak ', count: 1 },
  { value: 'Pine', count: 4 },
  { value: 'Maple  Tree', count: 1 },
  { value: 'Maple Tree', count: 1 },
  { value: '', count: 3 },
  { value: '   ', count: 1 },
  { value: null as unknown as string, count: 7 },
];

describe('pick list from values', () => {
  const plan = planPickList(rows);

  it('keeps blanks apart and never lists them', () => {
    expect(plan.blankCount).toBe(11);
    expect(plan.filledCount).toBe(14);
    expect(plan.groups.map((g) => g.value)).toEqual(['Maple Tree', 'Oak', 'Pine']);
  });

  it('groups near-duplicates and keeps the most used spelling', () => {
    const oak = plan.groups.find((g) => g.value === 'Oak')!;
    expect(oak.count).toBe(8);
    expect(oak.variants.map((v) => v.value)).toEqual(['Oak', 'oak', ' Oak ']);
    expect(plan.duplicateGroups).toBe(2);
  });

  it('counts the records a merge would change', () => {
    // oak (2), " Oak " (1) and "Maple  Tree" (1) or "Maple Tree" (1), whichever is not kept
    expect(plan.recordsToMerge).toBe(4);
    expect(mergeMapping(plan).get('oak')).toBe('Oak');
    expect(mergeMapping(plan).get(' Oak ')).toBe('Oak');
    expect(mergeMapping(plan).has('Oak')).toBe(false);
  });

  it('without merging, every stored spelling stays valid', () => {
    const codes = pickListValues(plan, false).map((v) => v.code);
    for (const r of rows) {
      if (r.value && r.value.trim()) expect(codes).toContain(r.value);
    }
    expect(pickListValues(plan, false).find((v) => v.code === ' Oak ')!.label).toBe('Oak');
  });

  it('with merging, only the kept spellings are listed', () => {
    expect(pickListValues(plan, true)).toEqual([
      { code: 'Maple Tree', label: 'Maple Tree' },
      { code: 'Oak', label: 'Oak' },
      { code: 'Pine', label: 'Pine' },
    ]);
  });

  it('refuses an empty field, free text and a list past the limit; merging can bring it under', () => {
    expect(planProblem(planPickList([{ value: '', count: 3 }]), false, false)).toMatch(/no values/);
    expect(planProblem(planPickList([{ value: 'x'.repeat(200), count: 1 }]), false, false)).toMatch(/free text/);
    const many = Array.from({ length: PICK_LIST_HARD_LIMIT + 1 }, (_, i) => ({ value: `v${i}`, count: 1 }));
    expect(planProblem(planPickList(many), true, false)).toMatch(/too many/);
    expect(planProblem(planPickList(rows), false, true)).toMatch(/too many/);
    const dup = Array.from({ length: 150 }, (_, i) => [
      { value: `v${i}`, count: 2 },
      { value: `V${i}`, count: 1 },
    ]).flat();
    const p = planPickList(dup);
    expect(planProblem(p, false, false)).toMatch(/too many/);
    expect(planProblem(p, true, false)).toBeNull();
  });

  it('only turns an open text field into a list', () => {
    const layer = {
      parentFkColumn: 'parent',
      rules: [{ kind: 'calculate', field: 'auto', enabled: true }],
      fields: [
        { name: 'a', type: 'string' },
        { name: 'n', type: 'number' },
        { name: 'd', type: 'string', domain: { type: 'range', min: 0, max: 1 } },
        { name: 'parent', type: 'string' },
        { name: 'auto', type: 'string' },
      ],
    } as unknown as Parameters<typeof fieldProblem>[0];
    expect(fieldProblem(layer, 'a')).toBeNull();
    expect(fieldProblem(layer, 'n')).toMatch(/text/);
    expect(fieldProblem(layer, 'd')).toMatch(/already/);
    expect(fieldProblem(layer, 'parent')).toMatch(/parent/);
    expect(fieldProblem(layer, 'auto')).toMatch(/rule/);
    expect(fieldProblem(layer, 'zzz')).toMatch(/no field/);
  });

  it('sets the list on one field of one layer and leaves the rest', () => {
    const data = {
      layers: [
        { id: 'a', fields: [{ name: 'x', type: 'string', label: 'X', nullable: true }, { name: 'y', type: 'string', label: 'Y', nullable: true }] },
        { id: 'b', fields: [{ name: 'x', type: 'string', label: 'X', nullable: true }] },
      ],
    };
    const out = withFieldPickList(data, 'a', 'x', [{ code: 'q', label: 'q' }]) as typeof data;
    expect(out.layers[0]!.fields[0]).toMatchObject({ label: 'X', domain: { type: 'coded-value', values: [{ code: 'q', label: 'q' }] } });
    expect(out.layers[0]!.fields[1]).not.toHaveProperty('domain');
    expect(out.layers[1]!.fields[0]).not.toHaveProperty('domain');
  });

  it('the list it builds accepts every value the records hold, and refuses a new spelling', () => {
    const field: FeatureField = {
      name: 'species',
      type: 'string',
      label: 'Species',
      nullable: true,
      domain: { type: 'coded-value', values: pickListValues(plan, false) },
    };
    for (const r of rows) {
      if (r.value && r.value.trim()) {
        expect(validateFeatureProperties([field], { species: r.value }, { mode: 'patch' }).ok).toBe(true);
      }
    }
    expect(validateFeatureProperties([field], { species: 'Elm' }, { mode: 'patch' }).ok).toBe(false);
    expect(validateFeatureProperties([field], { species: null }, { mode: 'patch' }).ok).toBe(true);
  });

  it('marks the list as built from values, and a phone record off it is accepted and reported', () => {
    const data = withFieldPickList(
      { layers: [{ id: 'a', fields: [{ name: 'x', type: 'string', label: 'X', nullable: true }] }] },
      'a',
      'x',
      [{ code: 'Oak', label: 'Oak' }],
    ) as { layers: Array<{ fields: FeatureField[] }> };
    const field = data.layers[0]!.fields[0]!;
    expect(field.domain).toMatchObject({ type: 'coded-value', fromValues: true });
    const strict = validateFeatureProperties([field], { x: 'Elm' }, { mode: 'patch' });
    expect(strict.ok).toBe(false);
    const phone = validateFeatureProperties([field], { x: 'Elm' }, { mode: 'patch', lenientFromValues: true });
    expect(phone.ok).toBe(true);
    expect(phone.outsideList).toEqual({ x: 'Elm' });
    expect(phone.value.x).toBe('Elm');
    const near = validateFeatureProperties([field], { x: ' oak ' }, { mode: 'patch', lenientFromValues: true });
    expect(near.value.x).toBe('Oak');
    expect(near.outsideList).toBeUndefined();
    // An ordinary list keeps today's rule, phone or not.
    const plain: FeatureField = { ...field, domain: { type: 'coded-value', values: [{ code: 'Oak', label: 'Oak' }] } };
    expect(validateFeatureProperties([plain], { x: 'Elm' }, { mode: 'patch', lenientFromValues: true }).ok).toBe(false);
  });

  it('finds values off the list, suggests the near match, and checks the fixes', () => {
    const codes = ['Oak', 'Pine'];
    const out = outsideValues(codes, [
      { value: 'Oak', count: 5 },
      { value: 'oak ', count: 2 },
      { value: 'Elm', count: 3 },
      { value: null, count: 9 },
      { value: '  ', count: 1 },
    ]);
    expect(out).toEqual([
      { value: 'Elm', count: 3, suggestion: null },
      { value: 'oak ', count: 2, suggestion: 'Oak' },
    ]);
    const ok = planOutsideFixes(codes, out, [{ from: 'oak ', to: 'Oak' }, { from: 'Elm', add: true }]);
    expect(ok).toEqual({ mapping: new Map([['oak ', 'Oak']]), added: ['Elm'] });
    expect(planOutsideFixes(codes, out, [{ from: 'Elm', to: 'Maple' }])).toHaveProperty('problem');
    expect(planOutsideFixes(codes, out, [{ from: 'Elm' }])).toHaveProperty('problem');
    expect(planOutsideFixes(codes, out, [{ from: 'oak ', add: true }])).toHaveProperty('problem');
    // A value fixed by someone else in the meantime is skipped, not an error.
    expect(planOutsideFixes(codes, out, [{ from: 'gone', to: 'Oak' }])).toEqual({ mapping: new Map(), added: [] });
    const data = { layers: [{ id: 'a', fields: [{ name: 'x', type: 'string', label: 'X', nullable: true, domain: { type: 'coded-value', fromValues: true, values: [{ code: 'Oak', label: 'Oak' }] } }] }] };
    const next = withPickListEntries(data, 'a', 'x', ['Elm']) as typeof data;
    expect(builtListCodes(next.layers[0] as never, 'x')).toEqual(['Oak', 'Elm']);
    expect(builtListCodes({ fields: [{ name: 'x', type: 'string', label: 'X', nullable: true }] }, 'x')).toBeNull();
  });

  it('the phone exception still enforces the length limit', () => {
    const field: FeatureField = {
      name: 'x',
      type: 'string',
      label: 'X',
      nullable: true,
      storage: { maxLength: 10 },
      domain: { type: 'coded-value', fromValues: true, values: [{ code: 'Oak', label: 'Oak' }] },
    };
    const long = 'y'.repeat(5000);
    const strict = validateFeatureProperties([field], { x: long }, { mode: 'patch' });
    const phone = validateFeatureProperties([field], { x: long }, { mode: 'patch', lenientFromValues: true });
    expect(strict.ok).toBe(false);
    expect(phone.ok).toBe(false);
    expect(phone.violations[0]?.code).toBe('max-length');
    expect(phone.outsideList).toBeUndefined();
    // A short value off the list is still accepted and reported.
    expect(validateFeatureProperties([field], { x: 'Elm' }, { mode: 'patch', lenientFromValues: true }).outsideList).toEqual({ x: 'Elm' });
  });
});

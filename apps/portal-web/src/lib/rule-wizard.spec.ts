// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField } from '@gratis-gis/shared-types';
import { buildFillRule, describeRule, isQuotable, pickListColumnChoices, pickListSource, tryRule } from './rule-wizard';

const list = {
  title: 'Species',
  entries: [
    { code: 'QUAG', label: 'Quercus agrifolia', values: { common: 'Coast live oak' } },
    { code: 'PLRA', label: 'Platanus racemosa', values: { common: 'Western sycamore' } },
  ],
  columns: [{ key: 'common', label: 'Common name' }],
};
const fields = [
  { name: 'species', label: 'Species', type: 'string' },
  { name: 'common_name', label: 'Common name', type: 'string' },
] as unknown as FeatureField[];

const draft = { field: 'common_name', matchField: 'species', listTitle: 'Species', keyColumn: 'code', resultColumn: 'common', always: false };

describe('rule wizard', () => {
  it('builds a lookup rule', () => {
    const r = buildFillRule(draft, 'r1')!;
    expect(r.expression).toBe("lookup(layer('Species'), 'code', {{species}}, 'common')");
    expect(r.overwrite).toBe('empty');
    expect(describeRule(r)).toBe('Fill common_name from Species');
  });
  it('refuses names that cannot be quoted', () => {
    expect(buildFillRule({ ...draft, listTitle: "Bob's list" }, 'r1')).toBeNull();
    expect(isQuotable('a{b')).toBe(false);
  });
  it('lists built-in and extra columns', () => {
    expect(pickListColumnChoices(list).map((c) => c.key)).toEqual(['code', 'label', 'common']);
  });
  it('fills the common name in Try it', () => {
    const r = buildFillRule(draft, 'r1')!;
    const out = tryRule(r, fields, pickListSource(list), { species: 'QUAG' });
    expect(out.ok).toBe(true);
    expect(out.filled.common_name).toBe('Coast live oak');
  });
  it('reports no match without filling', () => {
    const r = buildFillRule(draft, 'r1')!;
    const out = tryRule(r, fields, pickListSource(list), { species: 'ZZZZ' });
    expect(out.filled.common_name ?? '').toBe('');
  });
  it('reports a missing column', () => {
    const r = buildFillRule({ ...draft, resultColumn: 'nope' }, 'r1')!;
    expect(tryRule(r, fields, pickListSource(list), {}).ok).toBe(false);
  });
});

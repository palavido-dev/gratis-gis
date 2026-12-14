// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LayerRule } from '@gratis-gis/shared-types';
import { resolveRuleSources, ruleSourceNames } from './layer-rules-sources.js';

const calc = (expression: string): LayerRule => ({ id: 'c', kind: 'calculate', field: 'x', trigger: 'both', expression });

describe('ruleSourceNames', () => {
  it('collects layer names from expressions and link sources, once, skipping disabled rules', () => {
    const names = ruleSourceNames([
      calc("lookup(layer('Species'), 'code', {{s}}, 'n')"),
      { ...calc("count(layer('Species'))"), id: 'd' },
      { id: 'l', kind: 'link', field: 'p', source: 'Parks', keyField: 'gid', trigger: 'both', expression: '' },
      { ...calc("count(layer('Off'))"), id: 'o', enabled: false },
      { ...calc('((('), id: 'bad' },
    ]);
    expect(names.sort()).toEqual(['Parks', 'Species']);
  });
});

describe('resolveRuleSources', () => {
  const owner = { id: 'u1' } as never;
  const items = [
    { id: 'p', title: 'Species', type: 'pick_list', data: { columns: [{ key: 'common_name', label: 'Common name' }], entries: [{ code: 'A', label: 'Apple', values: { common_name: 'Apple tree', junk: 'x' } }] } },
    {
      id: 'l',
      title: 'parks',
      type: 'data_layer',
      data: { version: 3, layers: [{ id: 'main', fields: [{ name: 'gid', type: 'string' }] }] },
    },
  ];
  const deps = (rows = true) => ({
    findItems: async () => items,
    visibleWhere: () => ({}),
    ...(rows
      ? { readFeatures: async () => [{ id: 'f1', properties: { gid: 'g1' }, geometry: null }] }
      : {}),
  });

  it('builds a pick list source with its extra columns', async () => {
    const m = await resolveRuleSources(deps(), owner, ['Species']);
    const s = m.get('Species')!;
    expect(s.fields.map((f) => f.name).sort()).toEqual(['code', 'common_name', 'description', 'label']);
    expect(s.rows).toEqual([{ code: 'A', label: 'Apple', common_name: 'Apple tree' }]);
  });
  it('matches a layer title case-insensitively and reads its rows when asked', async () => {
    const s = (await resolveRuleSources(deps(), owner, ['Parks'])).get('Parks')!;
    expect(s.features).toHaveLength(1);
    expect(s.fields).toEqual([{ name: 'gid', type: 'string' }]);
  });
  it('gives shape only, with no rows read, for the save check', async () => {
    const s = (await resolveRuleSources(deps(false), owner, ['Parks'])).get('Parks')!;
    expect(s.features).toEqual([]);
  });
  it('leaves out a source that is not found or over the cap', async () => {
    const over = { ...deps(), readFeatures: async () => null };
    expect((await resolveRuleSources(over, owner, ['Parks'])).get('Parks')).toBeNull();
    expect((await resolveRuleSources(deps(), owner, ['Nope'])).get('Nope')).toBeNull();
  });
});

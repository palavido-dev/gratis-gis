// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LayerRule } from '@gratis-gis/shared-types';
import { resolveRuleSources, ruleSourceNames } from './layer-rules-sources.js';


const idsWithLabel =
  (all: Array<{ id: string; data: unknown }>) =>
  async (_orgId: string, labels: readonly string[]): Promise<string[]> =>
    all
      .filter((i) =>
        ((i.data as { layers?: Array<{ label?: string }> } | null)?.layers ?? []).some((l) =>
          labels.includes((l.label ?? '').toLowerCase()),
        ),
      )
      .map((i) => i.id);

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
      data: { version: 3, layers: [{ id: 'main', label: 'Park boundaries', fields: [{ name: 'gid', type: 'string' }] }] },
    },
  ];
  const deps = (rows = true) => ({
    findItems: async () => items,
    visibleWhere: () => ({}),
    itemIdsWithSublayerLabel: idsWithLabel(items),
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
  it('leaves out a layer the owner reads only part of', async () => {
    const limited = { ...deps(), readsPartOfLayer: async () => true };
    expect((await resolveRuleSources(limited, owner, ['Parks'])).get('Parks')).toBeNull();
    const whole = { ...deps(), readsPartOfLayer: async () => false };
    expect((await resolveRuleSources(whole, owner, ['Parks'])).get('Parks')!.features).toHaveLength(1);
  });
  it('leaves out a source that is not found or over the cap', async () => {
    const over = { ...deps(), readFeatures: async () => null };
    expect((await resolveRuleSources(over, owner, ['Parks'])).get('Parks')).toBeNull();
    expect((await resolveRuleSources(deps(), owner, ['Nope'])).get('Nope')).toBeNull();
  });

  describe('which layer a name means (same order as the devices)', () => {
    const multi = {
      id: 'm',
      title: 'Parks item',
      type: 'data_layer',
      data: {
        version: 3,
        layers: [
          { id: 'a', label: 'Parks', fields: [{ name: 'pk', type: 'string' }] },
          { id: 'b', label: 'Trails', fields: [{ name: 'tk', type: 'string' }] },
        ],
      },
    };
    const run = (all: unknown[], name: string) =>
      resolveRuleSources(
        { findItems: async () => all as never, visibleWhere: () => ({}), itemIdsWithSublayerLabel: idsWithLabel(all as never), readFeatures: async () => [] },
        owner,
        [name],
      ).then((m) => m.get(name));

    it('finds a sublayer by its label, not the first layer of the item', async () => {
      const s = await run([multi], 'trails');
      expect(s?.fields).toEqual([{ name: 'tk', type: 'string' }]);
    });
    it('uses an item title only when it names one layer', async () => {
      expect(await run([multi], 'Parks item')).toBeNull();
      expect((await run([items[1]], 'parks'))?.features).toEqual([]);
    });
    it('refuses to guess when two layers share a label', async () => {
      const other = { ...multi, id: 'm2', title: 'Other' };
      expect(await run([multi, other], 'Parks')).toBeNull();
    });
  });
});

describe('many data layers in the org', () => {
  it('still resolves a title and a pick list, and finds a label without scanning', async () => {
    const owner = { id: 'u1', orgId: 'o' } as never;
    const target = { id: 't', title: 'Parks item', type: 'data_layer', data: { version: 3, layers: [{ id: 'p', label: 'Park boundaries', fields: [] }] } };
    const list = { id: 'l', title: 'Species', type: 'pick_list', data: { entries: [{ code: 'A', label: 'a' }] } };
    const many = [target, list];
    let asked: readonly string[] = [];
    const deps = {
      findItems: async (where: unknown) => {
        const w = JSON.stringify(where);
        return many.filter((i) => w.includes(i.id) || w.includes(i.title)) as never;
      },
      visibleWhere: () => ({}),
      itemIdsWithSublayerLabel: async (_o: string, labels: readonly string[]) => {
        asked = labels;
        return idsWithLabel(many)('o', labels);
      },
      readFeatures: async () => [],
    };
    const r = await resolveRuleSources(deps as never, owner, ['Park boundaries', 'Species']);
    expect(asked).toEqual(['park boundaries', 'species']);
    expect(r.get('Park boundaries')?.features).toEqual([]);
    expect(r.get('Species')?.rows).toHaveLength(1);
  });
});

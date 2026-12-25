// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerFeaturesService } from './features.service.js';

const rule = (id: string, source: string) => ({
  id,
  kind: 'calculate',
  field: 'common',
  trigger: 'both',
  expression: `lookup(layer('${source}'), 'code', {{species}}, 'common_name')`,
});

function ids(rules: unknown[], sources: unknown[]) {
  const self = {
    loadLayerSchema: async () => ({ rules }),
    loadRuleSources: async () => sources,
  };
  return (DataLayerFeaturesService.prototype as never as Record<string, (this: unknown, ...a: unknown[]) => Promise<Record<string, string | null>>>)[
    'ruleListIds'
  ]!.call(self, 'I', 'L');
}

describe('ruleListIds', () => {
  it('names the pick list the server resolved to', async () => {
    const out = await ids([rule('a', 'Species')], [{ name: 'Species', fields: [], rows: [], itemId: 'P1' }]);
    expect(out).toEqual({ Species: 'P1' });
  });
  it('gives null for a layer source and for a name that resolved to nothing', async () => {
    const out = await ids(
      [rule('a', 'Parks'), rule('b', 'Missing')],
      [{ name: 'Parks', fields: [], rows: [], features: [], itemId: 'X' }],
    );
    expect(out).toEqual({ Parks: null, Missing: null });
  });
});

describe('loadRuleSources with pinned tables (#1659)', () => {
  const rules = [rule('a', 'Species')];
  const src = (itemId: string) => ({ name: 'Species', fields: [], rows: [], itemId });
  const load = (
    schema: Record<string, unknown>,
    byWho: Record<string, Record<string, unknown>>,
    memo = new Map(),
    warnings: string[] = [],
  ) => {
    const asked: Array<{ who: string; pins: unknown }> = [];
    const self = {
      ruleSourceMemo: memo,
      log: { warn: (m: string) => warnings.push(m) },
      authSync: { principalForUserId: async (id: string) => (id === 'gone' ? null : { id }) },
      resolveSourcesFor: async (who: { id: string }, _names: string[], pins: unknown) => {
        asked.push({ who: who.id, pins });
        return new Map(Object.entries(byWho[who.id] ?? {}));
      },
    };
    const call = (DataLayerFeaturesService.prototype as never as Record<string, (this: unknown, ...a: unknown[]) => Promise<unknown[]>>)['loadRuleSources']!;
    return { run: () => call.call(self, { rules, ownerId: 'owner', ...schema }), asked };
  };
  const pin = (itemId: string) => ({ species: { itemId, kind: 'pick_list' } });

  it('hands the recorded pins to both people', async () => {
    const t = load(
      { rulesSetBy: 'setter', rulePins: pin('P1') },
      { owner: { Species: { source: src('P1'), pin: { itemId: 'P1' } } }, setter: { Species: { source: src('P1'), pin: { itemId: 'P1' } } } },
    );
    expect(await t.run()).toEqual([src('P1')]);
    expect(t.asked.map((a) => a.who)).toEqual(['owner', 'setter']);
    expect(t.asked.every((a) => JSON.stringify(a.pins) === JSON.stringify(pin('P1')))).toBe(true);
  });
  it('reads nothing when the two people land on different tables', async () => {
    const t = load(
      { rulesSetBy: 'setter', rulePins: pin('P1') },
      { owner: { Species: { source: src('P1'), pin: { itemId: 'P1' } } }, setter: { Species: { source: src('P2'), pin: { itemId: 'P2' } } } },
    );
    expect(await t.run()).toEqual([]);
  });
  it('reads nothing when the person who last saved the rules no longer exists', async () => {
    const t = load(
      { rulesSetBy: 'gone', rulePins: pin('P1') },
      { owner: { Species: { source: src('P1'), pin: { itemId: 'P1' } } } },
    );
    expect(await t.run()).toEqual([]);
  });
  it('reads nothing, and says so, when the pinned table is refused', async () => {
    const warnings: string[] = [];
    const t = load(
      { rulePins: pin('P1') },
      { owner: { Species: { source: null, note: 'refused' } } },
      new Map(),
      warnings,
    );
    expect(await t.run()).toEqual([]);
    expect(warnings.join()).toMatch(/open the rules and save them again/);
  });
  it('tells the owner to save again when the name stood in for a table that is gone', async () => {
    const warnings: string[] = [];
    const t = load(
      { rulePins: pin('P1') },
      { owner: { Species: { source: src('P3'), pin: { itemId: 'P3' }, note: 'fell-back' } } },
      new Map(),
      warnings,
    );
    expect(await t.run()).toEqual([src('P3')]);
    expect(warnings.join()).toMatch(/save them again/);
  });
  it('picks up a changed pin at once instead of waiting for the memo', async () => {
    const memo = new Map();
    const owner = (id: string) => ({ owner: { Species: { source: src(id), pin: { itemId: id } } } });
    expect(await load({ rulePins: pin('P1') }, owner('P1'), memo).run()).toEqual([src('P1')]);
    expect(await load({ rulePins: pin('P2') }, owner('P2'), memo).run()).toEqual([src('P2')]);
  });
});

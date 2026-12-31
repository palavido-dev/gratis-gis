// SPDX-License-Identifier: AGPL-3.0-or-later
import type { LayerRule } from '@gratis-gis/shared-types';
import {
  layerRulesChanged,
  pinFor,
  pinsForLayer,
  RULE_PINS_KEY,
  stampRulePins,
  withoutRulePins,
  type LayerPins,
} from './layer-rule-pins.js';
import { resolveRuleSourcesDetailed } from './layer-rules-sources.js';
import { savePins } from './layer-rule-pins-save.js';

const rule = (expression: string): LayerRule => ({ id: 'r', kind: 'constraint', field: 'x', trigger: 'both', expression });
const species = "exists(layer('Species'), 'code', {{s}})";
const layerData = (rules: LayerRule[], extra: Record<string, unknown> = {}) => ({
  version: 3,
  layers: [{ id: 'L1', label: 'Sites', rules, fields: [] }],
  ...extra,
});
const pin = { itemId: 'p1', kind: 'pick_list' as const };

describe('pins on layer data', () => {
  it('drops a pin sent by a client, and keeps the recorded one only for names the rules still read', () => {
    const prev = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin, gone: pin } } });
    const sent = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: { itemId: 'evil', kind: 'pick_list' } } } });
    const out = stampRulePins({ prevData: prev, nextData: sent, fresh: new Map() });
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { species: pin } });
  });
  it('a client pin on a layer with no record is discarded', () => {
    const sent = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } });
    expect(stampRulePins({ prevData: layerData([rule(species)]), nextData: sent, fresh: new Map() })[RULE_PINS_KEY]).toBeUndefined();
    expect(withoutRulePins(sent)).not.toHaveProperty(RULE_PINS_KEY);
  });
  it('takes fresh pins for a layer whose rules changed, and drops pins when the rules go', () => {
    const fresh = new Map<string, LayerPins>([['L1', { species: { itemId: 'p2', kind: 'pick_list' } }]]);
    const out = stampRulePins({ prevData: layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } }), nextData: layerData([rule(species)]), fresh });
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { species: { itemId: 'p2', kind: 'pick_list' } } });
    const none = stampRulePins({ prevData: layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } }), nextData: layerData([]), fresh: new Map() });
    expect(none).not.toHaveProperty(RULE_PINS_KEY);
  });
  it('ignores malformed stored pins', () => {
    const d = { [RULE_PINS_KEY]: { L1: { a: { itemId: 5 }, b: { itemId: 'x', kind: 'form' }, c: { itemId: 'x', kind: 'data_layer' }, d: pin } } };
    expect(pinsForLayer(d, 'L1')).toEqual({ d: pin });
  });
  it('sees a rules change', () => {
    expect(layerRulesChanged(layerData([rule(species)]), layerData([rule(species)]), 'L1')).toBe(false);
    expect(layerRulesChanged(layerData([rule(species)]), layerData([rule('1 == 1')]), 'L1')).toBe(true);
  });
});

type Row = {
  id: string;
  orgId: string;
  title: string;
  type: string;
  data: unknown;
  deletedAt: Date | null;
  readable: string[];
};
const pick = (id: string, title: string, readable = ['owner', 'setter'], extra: Partial<Row> = {}): Row => ({
  id,
  orgId: 'o1',
  title,
  type: 'pick_list',
  data: { columns: [], entries: [{ code: 'A', label: 'Apple' }] },
  deletedAt: null,
  readable,
  ...extra,
});
const sites = (id: string, readable = ['owner', 'setter']): Row => ({
  id,
  orgId: 'o1',
  title: 'Sites',
  type: 'data_layer',
  data: { version: 3, layers: [{ id: 'main', label: 'Sites', fields: [{ name: 'gid', type: 'string' }] }] },
  deletedAt: null,
  readable,
});

function world(rows: Row[]) {
  const matches = (r: Row, w: Record<string, unknown>, who: string): boolean => {
    const and = (w.AND as Array<Record<string, unknown>> | undefined) ?? [w];
    return and.every((c) => {
      if ('__who' in c) return r.readable.includes(who) && r.orgId === 'o1';
      if ('id' in c && typeof c.id === 'string' && r.id !== c.id) return false;
      if ('id' in c && typeof c.id === 'object' && !((c.id as { in: string[] }).in.includes(r.id))) return false;
      if ('orgId' in c && r.orgId !== c.orgId) return false;
      if ('type' in c) {
        const t = c.type as string | { in: string[] };
        if (typeof t === 'string' ? r.type !== t : !t.in.includes(r.type)) return false;
      }
      if ('deletedAt' in c && c.deletedAt === null && r.deletedAt) return false;
      if ('OR' in c) {
        const ors = c.OR as Array<{ title: { equals: string } }>;
        if (!ors.some((o) => o.title.equals.toLowerCase() === r.title.toLowerCase())) return false;
      }
      return true;
    });
  };
  const depsFor = (who: string) => ({
    findItems: async (where: Record<string, unknown>) => rows.filter((r) => matches(r, where, who)),
    visibleWhere: () => ({ __who: true }),
    itemIdsWithSublayerLabel: async (_o: string, labels: readonly string[]) =>
      rows
        .filter((r) => r.type === 'data_layer')
        .filter((r) => ((r.data as { layers: Array<{ label: string }> }).layers).some((l) => labels.includes(l.label.toLowerCase())))
        .map((r) => r.id),
  });
  return { depsFor, rows };
}
const as = (who: string) => ({ id: who, orgId: 'o1' }) as never;
const run = (rows: Row[], who: string, names: string[], pins: LayerPins) =>
  resolveRuleSourcesDetailed(world(rows).depsFor(who) as never, as(who), names, pins);

describe('resolving a pinned name', () => {
  it('reads the pinned item even when a same-named one is made later', async () => {
    const rows = [pick('p1', 'Species'), pick('p2', 'Species')];
    const unpinned = await run(rows, 'owner', ['Species'], {});
    expect(unpinned.get('Species')!.source).toBeNull(); // ambiguous
    const pinned = await run(rows, 'owner', ['Species'], { species: pin });
    expect(pinned.get('Species')!.source?.name).toBe('Species');
    expect(pinned.get('Species')!.pin?.itemId).toBe('p1');
  });
  it('follows a rename', async () => {
    const r = await run([pick('p1', 'Plant list')], 'owner', ['Species'], { species: pin });
    expect(r.get('Species')!.source?.name).toBe('Species');
  });
  it('refuses, with no fallback to the name, when the pinned item is no longer readable', async () => {
    const rows = [pick('p1', 'Species', ['setter']), pick('p2', 'Species', ['owner'])];
    const r = await run(rows, 'owner', ['Species'], { species: pin });
    expect(r.get('Species')).toEqual({ source: null, note: 'refused' });
  });
  it('refuses when the pinned id is another kind of item', async () => {
    const r = await run([{ ...pick('p1', 'Species'), type: 'form' }, pick('p2', 'Species')], 'owner', ['Species'], { species: pin });
    expect(r.get('Species')!.source).toBeNull();
    expect(r.get('Species')!.note).toBe('refused');
  });
  it('refuses when the pinned sublayer is gone', async () => {
    const r = await run([sites('s1')], 'owner', ['Sites'], { sites: { itemId: 's1', kind: 'data_layer', layerId: 'other' } });
    expect(r.get('Sites')!.note).toBe('refused');
    const ok = await run([sites('s1')], 'owner', ['Sites'], { sites: { itemId: 's1', kind: 'data_layer', layerId: 'main' } });
    expect(ok.get('Sites')!.source?.fields).toEqual([{ name: 'gid', type: 'string' }]);
  });
  it('a pin to another org resolves to nothing, and the name is not used when that item exists', async () => {
    const r = await run([{ ...pick('p1', 'Species'), orgId: 'o2' }], 'owner', ['Species'], { species: pin });
    // Not in this org: treated as gone, and the name finds nothing here either.
    expect(r.get('Species')!.source).toBeNull();
  });
  it('falls back to the name when the pinned item is trashed, only for exactly one match', async () => {
    const trashed = pick('p1', 'Species', ['owner', 'setter'], { deletedAt: new Date() });
    const one = await run([trashed, pick('p3', 'Species')], 'owner', ['Species'], { species: pin });
    expect(one.get('Species')!.note).toBe('fell-back');
    expect(one.get('Species')!.pin?.itemId).toBe('p3');
    const two = await run([trashed, pick('p3', 'Species'), pick('p4', 'Species')], 'owner', ['Species'], { species: pin });
    expect(two.get('Species')!.source).toBeNull();
    const restored = await run([pick('p1', 'Species'), pick('p3', 'Species')], 'owner', ['Species'], { species: pin });
    expect(restored.get('Species')!.note).toBeUndefined();
    expect(restored.get('Species')!.pin?.itemId).toBe('p1');
  });
  it('a layer with no pins behaves as before: ambiguous stays missing', async () => {
    const r = await run([pick('p1', 'Species'), pick('p2', 'Species')], 'owner', ['Species'], {});
    expect(r.get('Species')!.source).toBeNull();
  });
});

describe('recording pins on save', () => {
  const save = async (rows: Row[], prev: unknown, next: unknown, saver = 'setter') => {
    const w = world(rows);
    const warnings: string[] = [];
    // The visibility marker carries who is asking, so one deps object serves both people.
    const deps = {
      findItems: async (where: Record<string, unknown>) => {
        const who = JSON.stringify(where).match(/"__who":"(\w+)"/)?.[1] ?? 'owner';
        return w.depsFor(who).findItems(where);
      },
      visibleWhere: (u: { id: string }) => ({ __who: u.id }),
      itemIdsWithSublayerLabel: async (o: string, l: readonly string[]) => w.depsFor('owner').itemIdsWithSublayerLabel(o, l),
    };
    const out = (await savePins({
      deps: deps as never,
      owner: as('owner'),
      saver: as(saver),
      prevData: prev,
      nextData: next,
      warn: (m) => warnings.push(m),
    })) as Record<string, unknown>;
    return { out, warnings };
  };

  it('pins a name both people resolve to the same item', async () => {
    const { out } = await save([pick('p1', 'Species')], null, layerData([rule(species)]));
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { species: pin } });
  });
  it('does not pin when the saver cannot read the table', async () => {
    const { out, warnings } = await save([pick('p1', 'Species', ['owner'])], null, layerData([rule(species)]));
    expect(out[RULE_PINS_KEY]).toBeUndefined();
    expect(warnings).toEqual(['Species']);
  });
  it('keeps a working pin when the name has become ambiguous, and drops a client-sent pin', async () => {
    const rows = [pick('p1', 'Species'), pick('p2', 'Species')];
    const prev = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } });
    const next = layerData([rule(species), { ...rule('1 == 1'), id: 'r2' }], {
      [RULE_PINS_KEY]: { L1: { species: { itemId: 'evil', kind: 'pick_list' } } },
    });
    const { out } = await save(rows, prev, next);
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { species: pin } });
  });
  it('keeps the pinned table when it is renamed and a coworker\'s table now has the name', async () => {
    // The owner renamed the pinned list; another list is now the one match for "Species".
    const rows = [pick('p1', 'Plant list'), pick('p2', 'Species')];
    const prev = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } });
    const { out, warnings } = await save(rows, prev, layerData([rule(species), { ...rule('1 == 1'), id: 'r2' }]));
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { species: pin } });
    expect(warnings).toEqual([]);
  });
  it('looks a name up again only for a rule that names a new source', async () => {
    const rows = [pick('p1', 'Plant list'), pick('p2', 'Species'), pick('p3', 'Soils')];
    const prev = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } });
    const next = layerData([rule(species), { ...rule("exists(layer('Soils'), 'code', {{s}})"), id: 'r2' }]);
    const { out } = await save(rows, prev, next);
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { species: pin, soils: { itemId: 'p3', kind: 'pick_list' } } });
  });
  it('does not keep an old pin that no longer passes for both people', async () => {
    const rows = [pick('p1', 'Species', ['setter']), pick('p2', 'Species', ['owner', 'setter'])];
    const prev = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } });
    const { out } = await save(rows, prev, layerData([rule(species), { ...rule('1 == 1'), id: 'r2' }]));
    // p1 is unreadable by the owner now, and the saver sees two tables by that name, so nothing is pinned.
    expect(out[RULE_PINS_KEY]).toBeUndefined();
  });
  it('a save that leaves the rules alone keeps the pins and ignores a client pin', async () => {
    const prev = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: pin } } });
    const next = layerData([rule(species)], { [RULE_PINS_KEY]: { L1: { species: { itemId: 'evil', kind: 'pick_list' } } } });
    const { out } = await save([pick('p1', 'Species'), pick('p9', 'Species')], prev, next);
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { species: pin } });
  });
});

describe('a rule source named like an object property', () => {
  it('keeps a pin under that name as plain data and does not touch any prototype', () => {
    const odd = "exists(layer('__proto__'), 'code', {{s}})";
    const data = { version: 3, layers: [{ id: '__proto__', label: 'Odd', rules: [rule(odd)], fields: [] }] };
    const fresh = new Map<string, LayerPins>([['__proto__', Object.fromEntries([['__proto__', pin]])]]);
    const stamped = stampRulePins({ prevData: {}, nextData: data, fresh });
    const pins = stamped[RULE_PINS_KEY] as Record<string, Record<string, unknown>>;
    expect(Object.getPrototypeOf(pins)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(pins, '__proto__')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(pins['__proto__'], '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).itemId).toBeUndefined();
    // Read back from stored data, the same pin is found.
    expect(pinsForLayer(JSON.parse(JSON.stringify(stamped)), '__proto__')).toEqual(Object.fromEntries([['__proto__', pin]]));
  });
});

describe('a source named like a built-in property', () => {
  const odd = ['Constructor', 'toString', '__proto__', 'hasOwnProperty'];
  const rows = [pick('c1', 'Constructor'), pick('c2', 'toString'), pick('c3', '__proto__'), pick('c4', 'hasOwnProperty')];

  it('finds no pin for it, on a layer with pins and on one without', () => {
    for (const pins of [{}, { species: pin }] as LayerPins[]) {
      for (const name of odd) expect(pinFor(pins, name)).toBeUndefined();
    }
    expect(pinFor({ species: pin }, 'Species')).toEqual(pin);
    expect(pinFor(undefined, 'Species')).toBeUndefined();
  });
  it('is no pin when it does not name an item and a kind', () => {
    expect(pinFor({ species: { kind: 'pick_list' } as never }, 'Species')).toBeUndefined();
    expect(pinFor({ species: { itemId: '', kind: 'pick_list' } as never }, 'Species')).toBeUndefined();
    expect(pinFor({ species: { itemId: 'p1', kind: 'form' } as never }, 'Species')).toBeUndefined();
    expect(pinFor({ sites: { itemId: 's1', kind: 'data_layer' } as never }, 'Sites')).toBeUndefined();
  });
  it('is looked up by its own name, never as an item with no id', async () => {
    for (const pins of [{}, { species: pin }] as LayerPins[]) {
      const r = await run([...rows, pick('p1', 'Species')], 'owner', odd, pins);
      for (const [i, name] of odd.entries()) {
        expect(r.get(name)!.note).toBeUndefined();
        expect(r.get(name)!.source?.name).toBe(name);
        expect(r.get(name)!.pin?.itemId).toBe(['c1', 'c2', 'c3', 'c4'][i]);
      }
    }
  });
  it('does not read an item of another name when there is none of its own', async () => {
    // No list called Constructor exists; a lookup with no id would have matched the one list there is.
    const r = await run([pick('p1', 'Species')], 'owner', ['Constructor', '__proto__'], { species: pin });
    expect(r.get('Constructor')!.source).toBeNull();
    expect(r.get('__proto__')!.source).toBeNull();
  });
});

describe('saving pins for a source named like a built-in property', () => {
  it('pins it to its own list', async () => {
    const world1 = world([pick('c1', 'Constructor')]);
    const warnings: string[] = [];
    const out = (await savePins({
      deps: world1.depsFor('owner') as never,
      owner: as('owner'),
      saver: as('owner'),
      prevData: null,
      nextData: layerData([rule("exists(layer('Constructor'), 'code', {{s}})")]),
      warn: (m) => warnings.push(m),
    })) as Record<string, unknown>;
    expect(out[RULE_PINS_KEY]).toEqual({ L1: { constructor: { itemId: 'c1', kind: 'pick_list' } } });
    expect(warnings).toEqual([]);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { planRefresh, ruleRefusalStops, sameGeometry, type ExistingFeature } from './feed-diff.js';
import type { FeedFeature } from './feed-types.js';

const pt = (x: number, y: number) => ({ type: 'Point', coordinates: [x, y] }) as never;
const inc = (id: string, extra: Record<string, unknown> = {}, geometry: unknown = pt(1, 2)): FeedFeature => ({
  properties: { id, ...extra },
  geometry: geometry as never,
});
const ex = (uuid: string, id: string, extra: Record<string, unknown> = {}, geometry: unknown = pt(1, 2)): ExistingFeature => ({
  id: uuid,
  properties: { id, ...extra, _created_by: 'u', _observation_id: 'o' },
  geometry,
});
const upsert = { mode: 'upsert' as const, keyField: 'id', removeMissing: false, maxDropPercent: 50 };
const replace = { mode: 'replace' as const, keyField: null, removeMissing: false, maxDropPercent: 50 };

describe('upsert by key', () => {
  it('adds, updates and leaves alone by key', () => {
    const plan = planRefresh(
      [ex('e1', 'a', { n: 1 }), ex('e2', 'b', { n: 2 })],
      [inc('a', { n: 1 }), inc('b', { n: 3 }), inc('c', { n: 4 })],
      upsert,
    );
    expect(plan.refused).toBeNull();
    expect(plan.unchanged).toBe(1);
    expect(plan.updates.map((u) => u.id)).toEqual(['e2']);
    expect(plan.creates.map((c) => c.properties.id)).toEqual(['c']);
    expect(plan.deletes).toEqual([]);
  });

  it('writes nothing when nothing changed, even with tiny coordinate noise from storage', () => {
    const plan = planRefresh(
      [ex('e1', 'a', { n: 1 }, pt(1.00000000001, 2))],
      [inc('a', { n: 1 }, pt(1, 2))],
      upsert,
    );
    expect(plan.creates).toHaveLength(0);
    expect(plan.updates).toHaveLength(0);
    expect(plan.deletes).toHaveLength(0);
    expect(plan.unchanged).toBe(1);
  });

  it('treats a missing value and null as the same, and 5 and "5" as different', () => {
    const same = planRefresh([ex('e1', 'a', {})], [inc('a', { note: null })], upsert);
    expect(same.unchanged).toBe(1);
    const diff = planRefresh([ex('e1', 'a', { n: 5 })], [inc('a', { n: '5' })], upsert);
    expect(diff.updates).toHaveLength(1);
  });

  it('keeps stored fields the feed does not carry', () => {
    const plan = planRefresh([ex('e1', 'a', { n: 1, mine: 'keep' })], [inc('a', { n: 2 })], upsert);
    expect(plan.updates[0]!.properties).toEqual({ id: 'a', n: 2, mine: 'keep' });
    expect(Object.keys(plan.updates[0]!.properties).some((k) => k.startsWith('_'))).toBe(false);
  });

  it('keeps the stored shape when the feed row has none', () => {
    const plan = planRefresh([ex('e1', 'a', { n: 1 }, pt(5, 5))], [inc('a', { n: 2 }, null)], upsert);
    expect(plan.updates[0]!.geometry).toEqual(pt(5, 5));
  });

  it('moves a feature whose shape changed', () => {
    const plan = planRefresh([ex('e1', 'a', {}, pt(1, 2))], [inc('a', {}, pt(1.5, 2))], upsert);
    expect(plan.updates).toHaveLength(1);
  });

  it('skips rows with no key and repeated keys, and says how many', () => {
    const plan = planRefresh([], [inc('a'), inc('a', { n: 9 }), { properties: { n: 1 }, geometry: null }, inc('  ')], upsert);
    expect(plan.creates).toHaveLength(1);
    expect(plan.skippedDuplicate).toBe(1);
    expect(plan.skippedNoKey).toBe(2);
  });

  it('removes what dropped out only when asked', () => {
    const existing = [ex('e1', 'a'), ex('e2', 'b'), ex('e3', 'c')];
    expect(planRefresh(existing, [inc('a'), inc('b')], upsert).deletes).toEqual([]);
    const plan = planRefresh(existing, [inc('a'), inc('b')], { ...upsert, removeMissing: true });
    expect(plan.deletes).toEqual(['e3']);
  });

  it('does not remove the feature of a row that was left out for not fitting the layer', () => {
    const existing = [ex('e1', 'a'), ex('e2', 'b')];
    const plan = planRefresh(existing, [inc('a')], { ...upsert, removeMissing: true, protectedKeys: new Set(['b']) });
    expect(plan.deletes).toEqual([]);
  });

  it('refuses a removal past the limit and changes nothing', () => {
    const existing = [ex('e1', 'a'), ex('e2', 'b'), ex('e3', 'c'), ex('e4', 'd')];
    const plan = planRefresh(existing, [inc('a'), inc('new')], { ...upsert, removeMissing: true, maxDropPercent: 50 });
    expect(plan.refused).toMatch(/remove 3 of 4 features/);
    expect(plan.creates).toHaveLength(0);
    expect(plan.deletes).toHaveLength(0);
  });

  it('needs a key field', () => {
    expect(planRefresh([], [inc('a')], { ...upsert, keyField: null }).refused).toMatch(/identifies a feature/);
  });
});

describe('replace', () => {
  it('swaps every feature', () => {
    const plan = planRefresh([ex('e1', 'a'), ex('e2', 'b')], [inc('a', { n: 2 }), inc('b'), inc('c')], replace);
    expect(plan.deletes.sort()).toEqual(['e1', 'e2']);
    expect(plan.creates).toHaveLength(3);
  });

  it('writes nothing when the feed is the same as the layer', () => {
    const plan = planRefresh([ex('e1', 'a', { n: 1 }), ex('e2', 'b')], [inc('b'), inc('a', { n: 1 })], replace);
    expect(plan.deletes).toHaveLength(0);
    expect(plan.creates).toHaveLength(0);
    expect(plan.unchanged).toBe(2);
  });

  it('is skipped when it would drop more than the limit', () => {
    const existing = Array.from({ length: 10 }, (_, i) => ex(`e${i}`, `k${i}`));
    const plan = planRefresh(existing, [inc('k0'), inc('k1')], replace);
    expect(plan.refused).toMatch(/remove 8 of 10/);
  });

  it('allows a smaller feed inside the limit', () => {
    const existing = Array.from({ length: 10 }, (_, i) => ex(`e${i}`, `k${i}`));
    const plan = planRefresh(existing, existing.slice(0, 6).map((e) => inc(String(e.properties.id))), replace);
    expect(plan.refused).toBeNull();
    expect(plan.deletes).toHaveLength(10);
  });
});

describe('an empty or broken response', () => {
  it.each([
    ['replace', replace],
    ['upsert', { ...upsert, removeMissing: true, maxDropPercent: 100 }],
  ])('never wipes the layer in %s mode, even with the limit at 100', (_name, opts) => {
    const plan = planRefresh([ex('e1', 'a')], [], opts);
    expect(plan.refused).toMatch(/returned no features/);
    expect(plan.deletes).toHaveLength(0);
    expect(plan.creates).toHaveLength(0);
  });

  it('is fine for an empty feed into an empty layer', () => {
    expect(planRefresh([], [], replace).refused).toBeNull();
  });
});

describe('sameGeometry', () => {
  it('compares type and coordinates within the tolerance', () => {
    expect(sameGeometry(pt(1, 2), pt(1, 2))).toBe(true);
    expect(sameGeometry(pt(1, 2), pt(1, 2.001))).toBe(false);
    expect(sameGeometry(null, null)).toBe(true);
    expect(sameGeometry(pt(1, 2), null)).toBe(false);
    expect(sameGeometry(pt(1, 2), { type: 'MultiPoint', coordinates: [[1, 2]] })).toBe(false);
  });
});

describe('ruleRefusalStops', () => {
  const base = { refused: 0, deletes: 0, existing: 100, maxDropPercent: 25 };
  it('lets a clean run through', () => {
    expect(ruleRefusalStops({ ...base, mode: 'replace' })).toBe(false);
  });
  it('stops a replace on any refusal, since the refused row would be deleted', () => {
    expect(ruleRefusalStops({ ...base, mode: 'replace', refused: 1 })).toBe(true);
  });
  it('counts refusals with removals against the drop limit in other modes', () => {
    expect(ruleRefusalStops({ ...base, mode: 'upsert', refused: 5, deletes: 10 })).toBe(false);
    expect(ruleRefusalStops({ ...base, mode: 'upsert', refused: 20, deletes: 10 })).toBe(true);
  });
});

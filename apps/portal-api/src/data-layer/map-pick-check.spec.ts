// SPDX-License-Identifier: AGPL-3.0-or-later
import { markPickedFeatures, markPickedFeaturesBatch, MAX_PICK_LOOKUPS } from './map-pick-check';
import type { MapRules } from './map-answer-write';

const rules: MapRules = {
  types: new Map([['pole', 'pick-feature']]),
  repeats: new Map([['visits', new Map([['asset', 'pick-feature' as const]])]]),
};
const ref = (id: string) => ({ itemId: 'item-1', layerKey: 'poles', featureId: id });

describe('markPickedFeatures', () => {
  it('leaves a feature the saver can read as it is, and asks once', async () => {
    const canRead = jest.fn(async () => true);
    const props = { pole: ref('a') };
    expect(await markPickedFeatures(rules, props, undefined, canRead)).toBe(props);
    expect(canRead).toHaveBeenCalledTimes(1);
  });

  it('marks one the saver cannot read, and a missing one the same way', async () => {
    const canRead = jest.fn(async () => false);
    const out = await markPickedFeatures(rules, { pole: ref('gone') }, undefined, canRead);
    expect(out).toEqual({ pole: { ...ref('gone'), unavailable: true } });
    const hidden = await markPickedFeatures(rules, { pole: ref('hidden') }, undefined, async () => false);
    expect(hidden).toEqual({ pole: { ...ref('hidden'), unavailable: true } });
  });

  it('never refuses, and a lookup that fails for any other reason leaves the answer unmarked', async () => {
    const out = await markPickedFeatures(rules, { pole: ref('a') }, undefined, async () => {
      throw new Error('connection timed out');
    });
    expect(out).toEqual({ pole: ref('a') });
    // A mark set by an earlier save stays when a changed-then-reverted answer cannot be looked up.
    const stored = { pole: { ...ref('a'), unavailable: true } };
    const same = await markPickedFeatures(rules, { pole: ref('a') }, stored, async () => {
      throw new Error('connection timed out');
    });
    expect(same).toEqual({ pole: { ...ref('a'), unavailable: true } });
  });

  it('keeps a stored answer that is not changed, without a lookup, and its stored mark', async () => {
    const canRead = jest.fn(async () => true);
    const stored = { pole: { ...ref('a'), unavailable: true } };
    // A phone sends the answer back without the server's mark.
    const out = await markPickedFeatures(rules, { pole: ref('a') }, stored, canRead);
    expect(out).toEqual({ pole: { ...ref('a'), unavailable: true } });
    expect(canRead).not.toHaveBeenCalled();
  });

  it('looks a changed answer up again and clears the mark when it is readable', async () => {
    const stored = { pole: { ...ref('a'), unavailable: true } };
    const out = await markPickedFeatures(rules, { pole: ref('b') }, stored, async () => true);
    expect(out).toEqual({ pole: ref('b') });
  });

  it('handles the entries of a repeating group by position', async () => {
    const canRead = jest.fn(async (_i: string, _l: string, f: string) => f === 'ok');
    const stored = { visits: [{ asset: ref('old') }] };
    const props = { visits: [{ asset: ref('old') }, { asset: ref('ok') }, { asset: ref('nope') }, { note: 'x' }] };
    const out = await markPickedFeatures(rules, props, stored, canRead);
    expect(out).toEqual({
      visits: [{ asset: ref('old') }, { asset: ref('ok') }, { asset: { ...ref('nope'), unavailable: true } }, { note: 'x' }],
    });
    expect(canRead).toHaveBeenCalledTimes(2);
  });

  it('ignores an empty or malformed answer and a form with no pick question', async () => {
    const canRead = jest.fn(async () => false);
    const props = { pole: null, visits: [{ asset: { itemId: 'only' } }] };
    expect(await markPickedFeatures(rules, props, undefined, canRead)).toBe(props);
    expect(canRead).not.toHaveBeenCalled();
    const none: MapRules = { types: new Map([['t', 'geotrace']]), repeats: new Map() };
    const p = { t: { type: 'LineString' } };
    expect(await markPickedFeatures(none, p, undefined, canRead)).toBe(p);
  });

  it('asks once per distinct feature in a batch', async () => {
    const canRead = jest.fn(async () => true);
    await markPickedFeaturesBatch(rules, [{ pole: ref('a') }, { pole: ref('a') }, { pole: ref('b') }], canRead);
    expect(canRead).toHaveBeenCalledTimes(2);
  });

  it('looks up at most 100 distinct features in a request and leaves the rest unmarked, readable or not', async () => {
    const many = Array.from({ length: MAX_PICK_LOOKUPS + 5 }, (_, i) => ({ pole: ref(`f${i}`) }));
    const asked = jest.fn(async () => false);
    const out = await markPickedFeaturesBatch(rules, many, asked);
    expect(asked).toHaveBeenCalledTimes(MAX_PICK_LOOKUPS);
    expect((out[0]!.pole as { unavailable?: boolean }).unavailable).toBe(true);
    // Row 101 and after: no lookup, so no mark (a valid pick is never marked for good because a request was big).
    expect(out[MAX_PICK_LOOKUPS]!.pole).toEqual(ref(`f${MAX_PICK_LOOKUPS}`));
    expect(out[MAX_PICK_LOOKUPS + 4]!.pole).toEqual(ref(`f${MAX_PICK_LOOKUPS + 4}`));
  });
});

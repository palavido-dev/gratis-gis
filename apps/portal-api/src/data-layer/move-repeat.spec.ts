// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  childRefusal,
  exposureRefusal,
  repeatAfterPhoneRead,
  repeatAfterStep,
  repeatAtStart,
  repeatRefusal,
  REPEAT_CHILD_CHANGED,
  REPEAT_ENDED_PHONE,
  REPEAT_ENDED_SWITCH,
  REPEAT_EXPOSED,
  REPEAT_NEVER_ON,
} from './move-repeat.js';

describe('the repeat flag starts off, and is on only for a layer the move made empty', () => {
  it('is on for a brand new layer', () => {
    expect(repeatAtStart({}, 0)).toEqual({ allowed: true });
    expect(repeatAtStart({ syncVersion: 0 }, 0)).toEqual({ allowed: true });
  });
  it.each([
    ['rows', {}, 5],
    ['a copy point', { copyPoint: {} }, 0],
    ['a move state', { moveState: { state: 'abandoned' } }, 0],
    ['attachment edits', { attachmentEdits: 2 }, 0],
    ['an import source', { source: { fileName: 'x' } }, 0],
    ['a sync version above 0 (rows added and deleted again)', { syncVersion: 3 }, 0],
  ])('is off for a layer that has %s', (_n, layer, rows) => {
    expect(repeatAtStart(layer as never, rows)).toEqual({ allowed: false, reason: REPEAT_NEVER_ON });
  });
  it('is never decided twice', () => {
    expect(repeatAtStart({ moveRepeat: { allowed: false, reason: 'x' } }, 0)).toEqual({ allowed: false, reason: 'x' });
    expect(repeatAtStart({ moveRepeat: { allowed: true } }, 9)).toEqual({ allowed: true });
  });
});

describe('the flag ends for good and nothing turns it back on', () => {
  const on = { moveRepeat: { allowed: true } };
  it.each(['switched', 'switchedBack', 'abandoned'])('ends at %s', (state) => {
    expect(repeatAfterStep(on, state)).toEqual({ allowed: false, reason: REPEAT_ENDED_SWITCH });
  });
  it.each(['copying', 'copied', 'verified'])('stays on at %s', (state) => {
    expect(repeatAfterStep(on, state)).toEqual({ allowed: true });
  });
  it('a step never turns an off flag on', () => {
    const off = { moveRepeat: { allowed: false, reason: 'x' } };
    for (const s of ['copying', 'copied', 'verified', 'switched']) expect(repeatAfterStep(off, s)).toEqual(off.moveRepeat);
    expect(repeatAfterStep({}, 'copying')).toBeUndefined();
  });
  it('a phone read ends it, and does nothing when it is already off or absent', () => {
    expect(repeatAfterPhoneRead(on)).toEqual({ allowed: false, reason: REPEAT_ENDED_PHONE });
    expect(repeatAfterPhoneRead({ moveRepeat: { allowed: false } })).toBeUndefined();
    expect(repeatAfterPhoneRead({})).toBeUndefined();
  });
});

describe('a repeat copy needs the flag; a layer that was never moved is not a repeat', () => {
  it('lets a never-moved layer through to the guard\'s other rules', () => {
    expect(repeatRefusal({})).toBeNull();
  });
  it('refuses a moved layer with no flag, an off flag, and says why', () => {
    expect(repeatRefusal({ moveState: { state: 'copying' } })).toBe(REPEAT_NEVER_ON);
    expect(repeatRefusal({ moveState: { state: 'copying' }, moveRepeat: { allowed: false, reason: 'because' } })).toBe('because');
    expect(repeatRefusal({ moveState: { state: 'copying' }, moveRepeat: { allowed: true } })).toBeNull();
  });
});

const itemsDb = (rows: Array<{ id: string; data_json: unknown }>) => async () => ({ rows });

describe('related layers must be exactly as their own copy left them', () => {
  const parent = (children: unknown[], relationships?: unknown[]) => ({ layers: [{ id: 'p' }, ...children], ...(relationships ? { relationships } : {}) });
  const none = itemsDb([]);

  it('passes when there are none, when a child was never written, and when it equals its copy point', async () => {
    expect(await childRefusal(none, parent([]), 'p')).toBeNull();
    expect(await childRefusal(none, parent([{ id: 'c', parentLayerId: 'p' }]), 'p')).toBeNull();
    expect(await childRefusal(none, parent([{ id: 'c', parentLayerId: 'p', syncVersion: 4, attachmentEdits: 1, copyPoint: { syncVersion: 4, attachmentEdits: 1 } }]), 'p')).toBeNull();
  });
  it('refuses a child edited since its copy, or with a photo changed, or edited with no copy point', async () => {
    for (const child of [
      { id: 'c', parentLayerId: 'p', syncVersion: 5, copyPoint: { syncVersion: 4 } },
      { id: 'c', parentLayerId: 'p', syncVersion: 4, attachmentEdits: 2, copyPoint: { syncVersion: 4, attachmentEdits: 1 } },
      { id: 'c', parentLayerId: 'p', syncVersion: 3 },
    ]) expect(await childRefusal(none, parent([child]), 'p')).toBe(REPEAT_CHILD_CHANGED);
  });
  it('looks through grandchildren but not at layers that are not related', async () => {
    const edited = { syncVersion: 2 };
    expect(await childRefusal(none, parent([{ id: 'c', parentLayerId: 'p' }, { id: 'g', parentLayerId: 'c', ...edited }]), 'p')).toBe(REPEAT_CHILD_CHANGED);
    expect(await childRefusal(none, parent([{ id: 'other', ...edited }]), 'p')).toBeNull();
  });
  it('reads the layers of related items too, and refuses one it cannot read', async () => {
    const rel = [{ relatedItemId: 'i1' }];
    expect(await childRefusal(itemsDb([{ id: 'i1', data_json: { layers: [{ id: 'x', syncVersion: 0 }] } }]), parent([], rel), 'p')).toBeNull();
    expect(await childRefusal(itemsDb([{ id: 'i1', data_json: { layers: [{ id: 'x', syncVersion: 3 }] } }]), parent([], rel), 'p')).toBe(REPEAT_CHILD_CHANGED);
    expect(await childRefusal(itemsDb([]), parent([], rel), 'p')).not.toBeNull();
    expect(await childRefusal(itemsDb([{ id: 'i1', data_json: null }]), parent([], rel), 'p')).not.toBeNull();
  });
});

describe('a layer others can reach is never repeated into', () => {
  const answers = (opts: { access?: string; shared?: boolean; mentioned?: boolean; missing?: boolean }) => async (sql: string) => {
    if (sql.includes('FROM item WHERE id')) return { rows: opts.missing ? [] : [{ org_id: 'o', access: opts.access ?? 'private' }] };
    if (sql.includes('item_share')) return { rows: opts.shared ? [{ n: 1 }] : [] };
    return { rows: opts.mentioned ? [{ n: 1 }] : [] };
  };
  it('passes a private, unshared, unmentioned layer', async () => {
    expect(await exposureRefusal(answers({}), 'i')).toBeNull();
  });
  it.each([
    ['org wide', { access: 'org' }],
    ['public', { access: 'public' }],
    ['shared', { shared: true }],
    ['used by a map or collection', { mentioned: true }],
    ['gone', { missing: true }],
  ])('refuses a layer that is %s', async (_n, opts) => {
    expect(await exposureRefusal(answers(opts), 'i')).toBe(REPEAT_EXPOSED);
  });
});

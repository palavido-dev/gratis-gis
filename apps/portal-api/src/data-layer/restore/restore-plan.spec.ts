// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  decide,
  decideUndo,
  revertFields,
  sameValue,
  type DecideInput,
  type Version,
} from './restore-plan.js';
import { analyseMistakes } from './restore-history.js';

const v = (
  id: string,
  attrs: Record<string, unknown> | null,
  o: Partial<Version> = {},
): Version => ({
  id,
  kind: 'update',
  txTime: new Date('2026-12-16T10:00:00Z'),
  authorSub: 'sam',
  attrs,
  geometry: null,
  geometryKey: null,
  ...o,
});
const ok = () => 'ok' as const;
const mist = (h: Version[]) =>
  analyseMistakes(h, (x) => x.id !== h[0]!.id && x.authorSub === 'sam')!;
const input = (o: Partial<DecideInput>): DecideInput => ({
  kind: 'changed',
  options: { mode: 'fields', removeAdded: false, includeEditedAfter: false },
  to: new Date('2026-12-16T11:00:00Z'),
  snapshotHead: 'last',
  lastObs: 'last',
  mistakes: {
    fields: ['condition'],
    geometryChanged: false,
    last: v('last', { condition: 'poor', notes: 'n' }),
  },
  before: v('before', { condition: 'good', notes: 'n' }),
  beforeDelete: null,
  beforeDeleteAuthorName: null,
  headRestoredAlready: false,
  headUndone: false,
  head: v('last', { condition: 'poor', notes: 'n' }),
  othersEdited: false,
  headAuthorName: 'Ana K.',
  check: ok,
  ...o,
});

describe('sameValue', () => {
  it('compares deeply and ignores key order', () => {
    expect(sameValue({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameValue(null, {})).toBe(false);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
  });
});

describe('revertFields', () => {
  it('puts back what still holds the edit, and leaves what changed again', () => {
    const r = revertFields({
      fields: ['a', 'b', 'c', 'd'],
      base: { a: 1, b: 1, c: 1 },
      wrote: { a: 2, b: 2, c: 2, d: 2 },
      now: { a: 2, b: 3, c: 1, d: 2 },
    });
    expect(r.set).toEqual({ a: 1 });
    expect(r.unset).toEqual(['d']); // the edit added d, so it is taken away
    expect(r.left).toEqual(['b']);
    expect(r.same).toEqual(['c']);
  });

  it('does not treat a missing field as an empty one', () => {
    const r = revertFields({ fields: ['a'], base: { a: null }, wrote: { a: 2 }, now: {} });
    expect(r.left).toEqual(['a']);
  });
});

describe('decide', () => {
  it('writes back only the fields the mistaken edits changed', () => {
    const d = decide(input({}));
    expect(d).toMatchObject({ action: 'update', fields: ['condition'], left: [] });
    expect((d as { attrs: Record<string, unknown> }).attrs).toEqual({
      condition: 'good',
      notes: 'n',
    });
  });

  it('keeps a later change to the same field, and says who made it', () => {
    const d = decide(
      input({
        snapshotHead: 'ana',
        head: v('ana', { condition: 'fair', notes: 'n' }, { authorSub: 'ana' }),
      }),
    );
    expect(d).toMatchObject({
      action: 'none',
      reason: 'changed_again',
      left: ['condition'],
      leftBy: 'Ana K.',
    });
  });

  it('skips a record edited after the period unless asked', () => {
    const late = v(
      'late',
      { condition: 'poor', notes: 'x' },
      { txTime: new Date('2026-12-16T12:00:00Z') },
    );
    expect(decide(input({ snapshotHead: 'late', head: late }))).toMatchObject({
      action: 'none',
      reason: 'edited_after',
    });
    const d = decide(
      input({
        snapshotHead: 'late',
        head: late,
        options: { mode: 'fields', removeAdded: false, includeEditedAfter: true },
      }),
    );
    expect((d as { attrs: Record<string, unknown> }).attrs).toEqual({
      condition: 'good',
      notes: 'x',
    });
  });

  it('skips a record whose head is not the one that was reviewed', () => {
    expect(decide(input({ snapshotHead: 'older' }))).toMatchObject({
      action: 'none',
      reason: 'changed_since_review',
    });
  });

  it('leaves records with unknown history, deleted afterwards, or already back', () => {
    expect(decide(input({ kind: 'unknown_before' }))).toMatchObject({ reason: 'unknown_before' });
    expect(decide(input({ head: v('last', null, { kind: 'delete' }) }))).toMatchObject({
      reason: 'deleted_since',
    });
    expect(decide(input({ kind: 'deleted' }))).toMatchObject({ reason: 'already_live' });
  });

  it('names a retry that finds its own earlier restore', () => {
    expect(decide(input({ snapshotHead: 'older', headRestoredAlready: true }))).toMatchObject({
      reason: 'restored_already',
    });
  });

  it('names a record that the undo of the same search changed', () => {
    expect(decide(input({ snapshotHead: 'older', headUndone: true }))).toMatchObject({
      reason: 'undone',
    });
  });

  it('brings a deleted record back from the version before the delete', () => {
    const del = v('last', null, { kind: 'delete' });
    const d = decide(
      input({ kind: 'deleted', head: del, beforeDelete: v('b2', { condition: 'good' }) }),
    );
    expect(d).toMatchObject({
      action: 'create',
      attrs: { condition: 'good' },
      geometry: null,
      left: [],
    });
  });

  it('takes the mistaken edit out of a deleted record, and keeps a good edit made in between', () => {
    const del = v('last', null, { kind: 'delete' });
    const before = v('b', { condition: 'good', notes: 'n0' });
    const wrote = v('w', { condition: 'poor', notes: 'n0' });
    // Ana changed notes between the mistaken edit and the delete.
    const now = v('n', { condition: 'poor', notes: 'ana' }, { authorSub: 'ana' });
    const d = decide(
      input({
        kind: 'deleted',
        head: del,
        before,
        mistakes: mist([before, wrote]),
        beforeDelete: now,
      }),
    );
    expect(d).toMatchObject({
      action: 'create',
      attrs: { condition: 'good', notes: 'ana' },
      fields: ['condition'],
      left: [],
    });
  });

  it('keeps good edits and a move made between two mistaken edits, deleted or not', () => {
    const g0 = { type: 'Point', coordinates: [0, 0] };
    const g1 = { type: 'Point', coordinates: [1, 1] };
    const before = v('b', { cond: 'A', notes: 'n0' }, { geometry: g0, geometryKey: 'g0' });
    const m1 = v('m1', { cond: 'B', notes: 'n0' }, { geometry: g0, geometryKey: 'g0' });
    const ana = v(
      'a',
      { cond: 'B', notes: 'ana' },
      { authorSub: 'ana', geometry: g1, geometryKey: 'g1' },
    );
    const m2 = v('m2', { cond: 'C', notes: 'ana' }, { geometry: g1, geometryKey: 'g1' });
    const mistakes = mist([before, m1, ana, m2]);
    expect(mistakes.fields).toEqual(['cond']);
    expect(mistakes.geometryChanged).toBe(false);
    const del = v('del', null, { kind: 'delete' });
    const d = decide(
      input({
        kind: 'deleted',
        head: del,
        lastObs: 'del',
        snapshotHead: 'del',
        before,
        mistakes,
        beforeDelete: m2,
      }),
    );
    expect(d).toMatchObject({
      action: 'create',
      attrs: { cond: 'A', notes: 'ana' },
      geometryWritten: false,
      left: [],
    });
    expect((d as { geometry: unknown }).geometry).toEqual(g1);
    const e = decide(
      input({ head: m2, lastObs: 'm2', snapshotHead: 'm2', before, mistakes, othersEdited: true }),
    );
    expect(e).toMatchObject({
      action: 'update',
      attrs: { cond: 'A', notes: 'ana' },
      geometryWritten: false,
    });
  });

  it('leaves a field of a deleted record that somebody changed after the mistaken edit', () => {
    const del = v('last', null, { kind: 'delete' });
    const before = v('b', { condition: 'good' });
    const wrote = v('w', { condition: 'poor' });
    const now = v('n', { condition: 'fair' }, { authorSub: 'ana' });
    const d = decide(
      input({
        kind: 'deleted',
        head: del,
        before,
        mistakes: mist([before, wrote]),
        beforeDelete: now,
        beforeDeleteAuthorName: 'Ana K.',
      }),
    );
    expect(d).toMatchObject({
      action: 'create',
      attrs: { condition: 'fair' },
      left: ['condition'],
      leftBy: 'Ana K.',
    });
  });

  it('removes added records only when asked, and only if nobody wrote since', () => {
    const base = { kind: 'added' as const, before: null };
    expect(decide(input(base))).toMatchObject({ reason: 'remove_added_off' });
    const on = { mode: 'fields' as const, removeAdded: true, includeEditedAfter: false };
    expect(decide(input({ ...base, options: on }))).toEqual({ action: 'delete' });
    expect(
      decide(input({ ...base, options: on, snapshotHead: 'x', head: v('x', {}) })),
    ).toMatchObject({ reason: 'edited_by_others' });
  });

  it('drops values the layer no longer accepts', () => {
    const gone = decide(input({ check: (f) => (f === 'condition' ? 'gone' : 'ok') }));
    expect(gone).toMatchObject({ action: 'none', reason: 'fields_gone' });
  });
});

describe('decideUndo', () => {
  const wrote = v('w', { condition: 'good', notes: 'n' });
  const prev = v('p', { condition: 'poor', notes: 'n' });
  const base = {
    action: 'update' as const,
    fields: ['condition'],
    geometry: false,
    writtenObs: 'w',
    prev,
    wrote,
    headAuthorName: null,
    check: ok,
  };

  it('puts the field back when nobody has touched it', () => {
    expect(decideUndo({ ...base, head: wrote })).toMatchObject({
      action: 'update',
      attrs: { condition: 'poor', notes: 'n' },
    });
  });

  it('keeps edits to other fields, and leaves a field changed again', () => {
    const other = v('x', { condition: 'good', notes: 'later' });
    expect(decideUndo({ ...base, head: other })).toMatchObject({
      action: 'update',
      attrs: { condition: 'poor', notes: 'later' },
    });
    const again = v('y', { condition: 'fair', notes: 'n' });
    expect(decideUndo({ ...base, head: again })).toMatchObject({
      action: 'none',
      reason: 'edited_since',
      left: ['condition'],
    });
  });

  it('removes a record the restore brought back only if it is untouched', () => {
    const c = { ...base, action: 'create' as const };
    expect(decideUndo({ ...c, head: wrote })).toEqual({ action: 'delete' });
    expect(decideUndo({ ...c, head: v('z', {}) })).toMatchObject({ reason: 'edited_since' });
  });
});

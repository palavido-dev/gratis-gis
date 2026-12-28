// SPDX-License-Identifier: AGPL-3.0-or-later
import { validate } from '@gratis-gis/form-schema';
import type { FormSchema } from '@gratis-gis/form-schema';

import { cleanSubmission } from './submission-clean.js';
import {
  assertRetiredIdsKeepType,
  nextRetiredTypes,
  assertNoReservedQuestionIds,
  collectRetainedAnswers,
  MAX_REMOVED_BYTES,
  withoutRetiredIds,
  MAX_UNRECOGNIZED_BYTES,
  MAX_UNRECOGNIZED_KEYS,
  nextRetiredIds,
  readRetiredIds,
  retainedCount,
  RETAINED_KEY,
} from './submission-orphans.js';

const form = (questions: unknown[]): FormSchema =>
  ({ schemaVersion: 1, id: 'f', title: 'F', questions }) as unknown as FormSchema;

const VISIT = { id: 'visit', type: 'text', label: 'Visit' };
const NOTES = { id: 'notes', type: 'text', label: 'Notes' };
const none = new Set<string>();

/** What the server does with a response queued against `edited`. */
function submitAgainst(edited: FormSchema, sent: Record<string, unknown>) {
  const cleaned = cleanSubmission(edited, sent);
  return { cleaned, ok: validate(edited, cleaned).ok };
}

describe('retired question ids', () => {
  it('records questions removed in a save, including inside groups, and keeps earlier ones', () => {
    const before = form([
      VISIT,
      NOTES,
      { id: 'g', type: 'group', label: 'G', repeat: {}, children: [{ id: 'kid', type: 'text', label: 'Kid' }] },
    ]);
    const after = form([VISIT]);
    const first = nextRetiredIds(before, after);
    expect(first.sort()).toEqual(['g', 'kid', 'notes']);
    const stored = { ...after, retiredQuestionIds: first };
    expect(nextRetiredIds(stored, after).sort()).toEqual(['g', 'kid', 'notes']);
    expect([...readRetiredIds(stored)].sort()).toEqual(['g', 'kid', 'notes']);
    expect(readRetiredIds({})).toEqual(new Set());
  });

  it('changes nothing for a label or order edit', () => {
    const before = form([VISIT, NOTES]);
    const after = form([{ ...NOTES, label: 'Remarks' }, VISIT]);
    expect(nextRetiredIds(before, after)).toEqual([]);
  });
});

describe('collectRetainedAnswers', () => {
  const f = form([VISIT]);

  it('keeps an answer to a removed question as sent', () => {
    const got = collectRetainedAnswers(f, { visit: 'a', notes: 'dusk' }, new Set(['notes']));
    expect(got).toEqual({ removed: { notes: 'dusk' } });
    expect(retainedCount({ [RETAINED_KEY]: got })).toBe(1);
  });

  it('finds nothing when every key is a question, even a hidden one or a blank one', () => {
    expect(collectRetainedAnswers(f, { visit: 'a', other: '' }, none)).toBeNull();
    expect(collectRetainedAnswers(f, { visit: 'a' }, none)).toBeNull();
  });

  it('keeps a removed repeat group whole and a removed question inside a repeat entry', () => {
    const withGroup = form([
      VISIT,
      { id: 'rows', type: 'group', label: 'R', repeat: {}, children: [{ id: 'a', type: 'text', label: 'A' }] },
    ]);
    const entries = [{ a: '1', b: 'x' }, { a: '2' }];
    const inner = collectRetainedAnswers(withGroup, { rows: entries }, new Set(['b']));
    expect(inner).toEqual({ removed: { 'rows[0].b': 'x' } });
    const whole = collectRetainedAnswers(f, { rows: entries }, new Set(['rows', 'a', 'b']));
    expect(whole).toEqual({ removed: { rows: entries } });
  });

  it('keeps keys the form never had as plain text within a count limit', () => {
    const sent: Record<string, unknown> = { visit: 'a' };
    for (let i = 0; i < MAX_UNRECOGNIZED_KEYS + 5; i++) sent[`junk${i}`] = { n: i };
    const got = collectRetainedAnswers(f, sent, none)!;
    expect(Object.keys(got.unrecognized!)).toHaveLength(MAX_UNRECOGNIZED_KEYS);
    expect(got.unrecognized!.junk0).toBe('{"n":0}');
    expect(got.cut).toBe(true);
    expect(got.removed).toBeUndefined();
  });

  it('cuts a very large unrecognized value and says so', () => {
    const got = collectRetainedAnswers(f, { big: 'x'.repeat(MAX_UNRECOGNIZED_BYTES * 2) }, none)!;
    expect(got.unrecognized!.big).toHaveLength(MAX_UNRECOGNIZED_BYTES);
    expect(got.cut).toBe(true);
  });

  it('does not trust a retained key sent by the request', () => {
    const got = collectRetainedAnswers(f, { [RETAINED_KEY]: { removed: { evil: 1 } } }, none)!;
    expect(got.removed).toBeUndefined();
    expect(typeof got.unrecognized![RETAINED_KEY]).toBe('string');
  });
});

describe('other form edits made while a response waits on a device', () => {
  // These record what the server does today. A refused response stays
  // in the collector's outbox as failed (respond-client drain).
  const sent = { visit: 'v', notes: 'dusk', count: 3, kind: 'a', rows: [{ a: '1' }] };

  it('a question removed: accepted, the answer is kept', () => {
    const edited = form([VISIT, { id: 'count', type: 'number', label: 'C' }]);
    const r = submitAgainst(edited, sent);
    expect(r.ok).toBe(true);
    expect(collectRetainedAnswers(edited, sent, new Set(['notes', 'kind', 'rows']))!.removed).toMatchObject({
      notes: 'dusk',
    });
  });

  it('a type changed from number to date: refused as invalid', () => {
    const edited = form([VISIT, { id: 'count', type: 'date', label: 'C' }]);
    expect(submitAgainst(edited, { visit: 'v', count: 3 }).ok).toBe(false);
  });

  it('a choice removed: refused as invalid', () => {
    const edited = form([
      VISIT,
      { id: 'kind', type: 'select-one', label: 'K', choices: [{ value: 'b', label: 'B' }] },
    ]);
    expect(submitAgainst(edited, { visit: 'v', kind: 'a' }).ok).toBe(false);
  });

  it('a required question added: refused as invalid', () => {
    const edited = form([VISIT, { id: 'extra', type: 'text', label: 'E', required: true }]);
    expect(submitAgainst(edited, { visit: 'v' }).ok).toBe(false);
  });

  it('a whole repeat group removed: accepted, the entries are kept', () => {
    const edited = form([VISIT]);
    expect(submitAgainst(edited, { visit: 'v', rows: [{ a: '1' }] }).ok).toBe(true);
    const got = collectRetainedAnswers(edited, { visit: 'v', rows: [{ a: '1' }] }, new Set(['rows', 'a']));
    expect(got!.removed).toEqual({ rows: [{ a: '1' }] });
  });
});

describe('limits and reserved ids', () => {
  it('stops keeping answers of removed questions at a byte limit and says so', () => {
    const f = form([VISIT]);
    const big = 'x'.repeat(MAX_REMOVED_BYTES / 2);
    const got = collectRetainedAnswers(
      f,
      { a: big, b: big, c: 'small' },
      new Set(['a', 'b', 'c']),
    )!;
    expect(Object.keys(got.removed!)).toEqual(['a', 'c']);
    expect(got.cut).toBe(true);
  });

  it('refuses the reserved question id and accepts others', () => {
    expect(() => assertNoReservedQuestionIds(form([VISIT, { id: RETAINED_KEY, type: 'text', label: 'X' }]))).toThrow(/reserved/);
    expect(() => assertNoReservedQuestionIds(form([VISIT]))).not.toThrow();
  });

  it('starts a new form with no retired ids, whatever was sent', () => {
    expect(withoutRetiredIds({ questions: [], retiredQuestionIds: ['a'], retiredQuestionTypes: { a: 'text' } })).toEqual({
      questions: [],
      retiredQuestionIds: [],
      retiredQuestionTypes: {},
    });
  });
});

describe('a removed question id is not given to another kind of question', () => {
  const form = (questions: Array<{ id: string; type: string }>, extra: Record<string, unknown> = {}) => ({
    id: 'f',
    schemaVersion: 1,
    title: 'F',
    questions,
    ...extra,
  });
  const before = form([{ id: 'color', type: 'select_one' }, { id: 'name', type: 'text' }]);
  const afterRemoval = form([{ id: 'name', type: 'text' }]);
  const saved = {
    ...afterRemoval,
    retiredQuestionIds: nextRetiredIds(before, afterRemoval),
    retiredQuestionTypes: nextRetiredTypes(before, afterRemoval),
  };

  it('records the type a removed question had', () => {
    expect(saved.retiredQuestionTypes).toEqual({ color: 'select_one' });
  });

  it('refuses a new question of another type under that id', () => {
    const reuse = form([{ id: 'name', type: 'text' }, { id: 'color', type: 'number' }]);
    expect(() => assertRetiredIdsKeepType(saved, reuse)).toThrow(/Choose another id/);
  });

  it('allows the same type back, so undo and putting the question back work', () => {
    const back = form([{ id: 'name', type: 'text' }, { id: 'color', type: 'select_one' }]);
    expect(() => assertRetiredIdsKeepType(saved, back)).not.toThrow();
  });

  it('refuses nothing on a form saved before the list existed', () => {
    const old = form([{ id: 'name', type: 'text' }]);
    expect(() => assertRetiredIdsKeepType(old, form([{ id: 'color', type: 'number' }]))).not.toThrow();
  });

  it('finds a reused id inside a group too', () => {
    const grouped = {
      ...form([{ id: 'name', type: 'text' }]),
      questions: [{ id: 'g', type: 'group', children: [{ id: 'color', type: 'number' }] }],
    };
    expect(() => assertRetiredIdsKeepType(saved, grouped)).toThrow(/color/);
  });

  it('forgets an id once it is back in use, so its type can change later, and records it again if removed again', () => {
    const putBack = form([{ id: 'name', type: 'text' }, { id: 'color', type: 'select_one' }]);
    const afterPutBack = {
      ...putBack,
      retiredQuestionIds: nextRetiredIds(saved, putBack),
      retiredQuestionTypes: nextRetiredTypes(saved, putBack),
    };
    expect(afterPutBack.retiredQuestionIds).toEqual([]);
    expect(afterPutBack.retiredQuestionTypes).toEqual({});
    // Changing the type of a question that is in use is not a reuse of a removed id.
    const changed = form([{ id: 'name', type: 'text' }, { id: 'color', type: 'number' }]);
    expect(() => assertRetiredIdsKeepType(afterPutBack, changed)).not.toThrow();
    // Removing it again records it again, with the type it had then.
    const removedAgain = form([{ id: 'name', type: 'text' }]);
    expect(nextRetiredIds(afterPutBack, removedAgain)).toEqual(['color']);
    expect(nextRetiredTypes(afterPutBack, removedAgain)).toEqual({ color: 'select_one' });
  });
});

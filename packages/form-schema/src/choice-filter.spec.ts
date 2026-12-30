// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  CURRENT_FORM_SCHEMA_VERSION,
  ENGINE_VERSION,
  CHOICE_FILTER_ENGINE_VERSION,
  allowedChoiceIndexes,
  choiceFilterProblems,
  clearNarrowedAnswers,
  evaluateFormState,
  outsideNarrowed,
  requiredEngineVersion,
  validate,
  type FormSchema,
  type Question,
} from './index.js';

const ch = (value: string, column: string, v: string) => ({ value, label: value, values: { [column]: v } });

const form: FormSchema = {
  schemaVersion: CURRENT_FORM_SCHEMA_VERSION,
  id: 'f',
  title: 'T',
  questions: [
    {
      id: 'state',
      type: 'select-one',
      label: 'State',
      choices: [{ value: 'tx', label: 'Texas' }, { value: 'la', label: 'Louisiana' }],
    },
    {
      id: 'county',
      type: 'select-one',
      label: 'County',
      choices: [ch('harris', 'state', 'tx'), ch('orleans', 'state', 'la'), ch('travis', 'state', 'tx'), ch('any', 'state', '')],
      choiceFilter: { rules: [{ column: 'state', source: 'state' }] },
    },
    {
      id: 'town',
      type: 'select-many',
      label: 'Town',
      choices: [ch('a', 'county', 'harris'), ch('b', 'county', 'harris'), ch('c', 'county', 'orleans')],
      choiceFilter: { rules: [{ column: 'county', source: 'county' }] },
    },
  ] as Question[],
} as FormSchema;

describe('narrowing choice lists', () => {
  it('offers only matching choices; blank-column choices only with orEmpty', () => {
    const q = form.questions[1]!;
    expect(allowedChoiceIndexes(q, { state: 'tx' })).toEqual([0, 2]);
    expect(allowedChoiceIndexes(q, {})).toEqual([]);
    const withEmpty = { ...q, choiceFilter: { rules: [{ column: 'state', source: 'state', orEmpty: true }] } } as Question;
    expect(allowedChoiceIndexes(withEmpty, { state: 'tx' })).toEqual([0, 2, 3]);
    expect(allowedChoiceIndexes(withEmpty, {})).toEqual([3]);
  });

  it('ANDs rules and treats a select-many source as any-of', () => {
    const q = {
      id: 'x',
      type: 'select-one',
      label: 'x',
      choices: [
        { value: 'p', label: 'p', values: { a: '1', b: 'u' } },
        { value: 'q', label: 'q', values: { a: '2', b: 'u' } },
        { value: 'r', label: 'r', values: { a: '1', b: 'w' } },
      ],
      choiceFilter: { rules: [{ column: 'a', source: 's' }, { column: 'b', source: 't' }] },
    } as Question;
    expect(allowedChoiceIndexes(q, { s: ['1', '2'], t: 'u' })).toEqual([0, 1]);
  });

  it('reports state with indexes, waiting and outside-list values', () => {
    const s = evaluateFormState(form, { state: 'tx', county: 'orleans' }).questions;
    const county = s.find((x) => x.id === 'county')!;
    expect(county.allowedChoices).toEqual([0, 2]);
    expect(county.outsideList).toEqual(['orleans']);
    expect(s.find((x) => x.id === 'state')!.allowedChoices).toBeUndefined();
    expect(s.find((x) => x.id === 'town')!.waitingOnEarlier).toBe(false);
    expect(evaluateFormState(form, {}).questions.find((x) => x.id === 'county')!.waitingOnEarlier).toBe(true);
  });

  it('does not clear on load: state only reports', () => {
    const r = { state: 'tx', county: 'orleans' };
    expect(evaluateFormState(form, r)).toBeDefined();
    expect(r).toEqual({ state: 'tx', county: 'orleans' });
  });

  it('clears a chain when the person changes the first answer, keeps allowed select-many values', () => {
    const before = { state: 'tx', county: 'harris', town: ['a', 'b'] };
    const { response, notes } = clearNarrowedAnswers(form, before, { ...before, state: 'la' });
    expect(response).toEqual({ state: 'la' });
    expect(notes.map((n) => n.id)).toEqual(['county', 'town']);
    const keep = clearNarrowedAnswers(
      form,
      { state: 'tx', county: 'harris', town: ['a', 'c'] },
      { state: 'tx', county: 'harris', town: ['a', 'c'] },
    );
    expect(keep.notes).toEqual([]);
  });

  it('removes only the disallowed values of a select-many', () => {
    const before = { state: 'la', county: 'orleans', town: ['c'] };
    const out = clearNarrowedAnswers(form, before, { ...before, county: 'harris' });
    expect(out.response).toEqual({ state: 'la', county: 'harris' });
    // town value 'c' is not under harris, 'c' removed entirely.
    expect(out.notes).toEqual([{ path: 'town', id: 'town', removed: ['c'] }]);
  });

  it('leaves an untouched stale answer alone when the earlier answer did not change', () => {
    const r = { state: 'tx', county: 'orleans' };
    expect(clearNarrowedAnswers(form, r, r).response).toBe(r);
    expect(outsideNarrowed(form, r)).toEqual([{ path: 'county', id: 'county', values: ['orleans'] }]);
  });

  it('does not make validate refuse a value inside the full list', () => {
    expect(validate(form, { state: 'tx', county: 'orleans' }).ok).toBe(true);
  });

  it('clears per repeat row', () => {
    const repeated: FormSchema = {
      ...form,
      questions: [
        {
          id: 'rows',
          type: 'group',
          label: 'Rows',
          repeat: { min: 0 },
          children: form.questions.slice(0, 2),
        } as unknown as Question,
      ],
    };
    const was = { rows: [{ state: 'tx', county: 'harris' }, { state: 'la', county: 'orleans' }] };
    const now = { rows: [{ state: 'la', county: 'harris' }, { state: 'la', county: 'orleans' }] };
    const out = clearNarrowedAnswers(repeated, was, now);
    expect(out.response).toEqual({ rows: [{ state: 'la' }, { state: 'la', county: 'orleans' }] });
    expect(out.notes.map((n) => n.path)).toEqual(['rows[0].county']);
  });

  it('flags bad filters', () => {
    const bad = {
      ...form,
      questions: [
        { ...form.questions[1]!, choiceFilter: { rules: [{ column: 'state', source: 'state' }] } },
        form.questions[0]!,
      ],
    } as FormSchema;
    expect(choiceFilterProblems(form)).toEqual([]);
    expect(choiceFilterProblems(bad).map((p) => p.questionId)).toEqual(['county']);
    const noCol = { ...form, questions: [form.questions[0]!, { ...form.questions[1]!, choiceFilter: { rules: [{ column: 'nope', source: 'state' }] } }] } as FormSchema;
    expect(choiceFilterProblems(noCol)[0]!.message).toMatch(/nope/);
  });

  it('clears a filtered answer inside a group when the source is outside it, and across two groups', () => {
    const [state, county] = form.questions as Question[];
    const grouped = (qs: Question[]): FormSchema => ({ ...form, questions: qs });
    const inGroup = grouped([state!, { id: 'g', type: 'group', label: 'G', children: [county!] } as unknown as Question]);
    const before = { state: 'la', county: 'orleans' };
    const out = clearNarrowedAnswers(inGroup, before, { state: 'tx', county: 'orleans' });
    expect(out.response).toEqual({ state: 'tx' });
    expect(out.notes.map((n) => n.id)).toEqual(['county']);
    const twoGroups = grouped([
      { id: 'g1', type: 'group', label: 'G1', children: [state!] } as unknown as Question,
      { id: 'g2', type: 'group', label: 'G2', children: [county!] } as unknown as Question,
    ]);
    expect(clearNarrowedAnswers(twoGroups, before, { state: 'tx', county: 'orleans' }).response).toEqual({ state: 'tx' });
  });

  it('a hidden source counts as unanswered', () => {
    const hidden = {
      ...form,
      questions: [{ ...form.questions[0]!, visibleIf: { op: 'eq', left: { ref: 'x' }, right: { value: true } } }, form.questions[1]!],
    } as FormSchema;
    const s = evaluateFormState(hidden, { x: false, state: 'tx' }).questions.find((q) => q.id === 'county')!;
    expect(s.allowedChoices).toEqual([]);
    expect(s.waitingOnEarlier).toBe(true);
  });

  it('stamps a form that uses a filter as newer than any engine, so no client fills it yet', () => {
    expect(requiredEngineVersion(form)).toBe(CHOICE_FILTER_ENGINE_VERSION);
    // A fixed number, so it never becomes a real engine by ENGINE_VERSION growing.
    expect(CHOICE_FILTER_ENGINE_VERSION).toBeGreaterThanOrEqual(1000);
    expect(requiredEngineVersion({ ...form, questions: form.questions.slice(0, 1) })).toBeLessThanOrEqual(ENGINE_VERSION);
  });
});

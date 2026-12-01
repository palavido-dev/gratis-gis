// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  CURRENT_FORM_SCHEMA_VERSION,
  effectiveResponse,
  evaluateFormState,
  pruneHidden,
  type Response,
  requiredEngineVersion,
  validate,
  type FormSchema,
  type Question,
} from './index.js';

/** #1002: a hidden question's stale answer must not keep others shown or required. */

const q = (over: Partial<Question> & { id: string }): Question =>
  ({ type: 'text', label: over.id, ...over }) as Question;

const form: FormSchema = {
  schemaVersion: CURRENT_FORM_SCHEMA_VERSION,
  id: 'f',
  title: 'T',
  questions: [
    q({ id: 'damage', type: 'boolean' }),
    q({
      id: 'kind',
      visibleIf: { op: 'eq', left: { ref: 'damage' }, right: { value: true } },
    }),
    q({
      id: 'water_depth',
      required: true,
      visibleIf: { op: 'eq', left: { ref: 'kind' }, right: { value: 'water' } },
    }),
  ],
};

const stale = { damage: false, kind: 'water' };

describe('hidden answers do not count (#1002)', () => {
  it('hides the child and does not require it', () => {
    const state = evaluateFormState(form, stale).questions;
    expect(state.find((s) => s.id === 'kind')!.visible).toBe(false);
    expect(state.find((s) => s.id === 'water_depth')!.visible).toBe(false);
    expect(validate(form, stale).ok).toBe(true);
  });

  it('still requires the child when the chain is visible', () => {
    const r = { damage: true, kind: 'water' };
    expect(validate(form, r).errors.map((e) => e.questionId)).toEqual(['water_depth']);
  });

  it('prunes the whole chain in one call', () => {
    expect(pruneHidden(form, { ...stale, water_depth: 5 })).toEqual({ damage: false });
  });

  it('is idempotent', () => {
    const once = pruneHidden(form, { ...stale, water_depth: 5 });
    expect(pruneHidden(form, once)).toEqual(once);
  });

  it('handles a hidden group whose child feeds another question', () => {
    const f: FormSchema = {
      ...form,
      questions: [
        q({ id: 'on', type: 'boolean' }),
        {
          id: 'g',
          type: 'group',
          label: 'G',
          children: [q({ id: 'a' })],
          visibleIf: { op: 'eq', left: { ref: 'on' }, right: { value: true } },
        } as Question,
        q({
          id: 'b',
          required: true,
          visibleIf: { op: 'eq', left: { ref: 'a' }, right: { value: 'x' } },
        }),
      ],
    };
    const r = { on: false, a: 'x' };
    expect(validate(f, r).ok).toBe(true);
    expect(pruneHidden(f, { ...r, b: 1 })).toEqual({ on: false });
  });

  it('works inside repeat instances', () => {
    const f: FormSchema = {
      ...form,
      questions: [
        {
          id: 'rows',
          type: 'group',
          label: 'Rows',
          repeat: { min: 0 },
          children: form.questions,
        } as unknown as Question,
      ],
    };
    const r = { rows: [stale] };
    expect(validate(f, r).ok).toBe(true);
    const paths = evaluateFormState(f, r)
      .questions.filter((s) => s.visible)
      .map((s) => s.path);
    expect(paths).toEqual(['rows', 'rows[0].damage']);
  });

  it('effectiveResponse returns the same object when nothing is hidden', () => {
    const r = { damage: true, kind: 'water' };
    expect(effectiveResponse(form.questions, r)).toBe(r);
  });

  it('stamps v3 only for forms that depend on a hidden question', () => {
    expect(requiredEngineVersion(form)).toBe(3);
    expect(requiredEngineVersion({ ...form, questions: [q({ id: 'x' })] })).toBe(1);
  });

  it('a stale answer does not decide a later neq test', () => {
    const f: FormSchema = {
      ...form,
      questions: [
        q({ id: 'damage', type: 'boolean' }),
        q({ id: 'kind', visibleIf: { op: 'eq', left: { ref: 'damage' }, right: { value: true } } }),
        q({
          id: 'followup',
          visibleIf: { op: 'neq', left: { ref: 'kind' }, right: { value: 'water' } },
        }),
        q({
          id: 'summary',
          required: true,
          visibleIf: { op: 'eq', left: { ref: 'followup' }, right: { value: 'foo' } },
        }),
      ],
    };
    const clean = { damage: false, followup: 'foo' };
    const stale = { ...clean, kind: 'water' };
    const errors = (r: Response) => validate(f, r).errors.map((e) => e.questionId);
    expect(errors(clean)).toEqual(['summary']);
    expect(errors(stale)).toEqual(['summary']);
  });

  it('terminates on a visibility cycle', () => {
    const f: FormSchema = {
      ...form,
      questions: [
        q({
          id: 'a',
          visibleIf: {
            op: 'not',
            operand: { op: 'eq', left: { ref: 'b' }, right: { value: 'x' } },
          },
        }),
        q({
          id: 'b',
          visibleIf: {
            op: 'not',
            operand: { op: 'eq', left: { ref: 'a' }, right: { value: 'x' } },
          },
        }),
      ],
    };
    const first = evaluateFormState(f, { a: 'x', b: 'x' });
    expect(evaluateFormState(f, { a: 'x', b: 'x' })).toEqual(first);
  });
});

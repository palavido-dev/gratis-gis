// SPDX-License-Identifier: AGPL-3.0-or-later
import { ENGINE_VERSION, validate, type FormSchema } from './index.js';
import { requiredEngineVersion } from './engine-version.js';

const form = (repeat: { min?: number; max?: number } | undefined, extra: object = {}): FormSchema =>
  ({
    schemaVersion: 1,
    id: 'f',
    title: 'F',
    questions: [
      {
        id: 'trees',
        type: 'group',
        label: 'Trees',
        repeat,
        children: [{ id: 'species', type: 'text', label: 'Species' }],
        ...extra,
      },
    ],
  }) as unknown as FormSchema;

describe('repeat group minimum entries', () => {
  it('refuses fewer entries than repeat.min, once, on the group', () => {
    const r = validate(form({ min: 2 }), { trees: [{ species: 'Oak' }] });
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual([{ questionId: 'trees', message: 'Add at least 2.' }]);
  });

  it('counts a missing answer as no entries', () => {
    expect(validate(form({ min: 1 }), {}).errors).toEqual([
      { questionId: 'trees', message: 'Add at least 1.' },
    ]);
    expect(validate(form({ min: 1 }), { trees: 'nope' }).errors).toEqual([
      { questionId: 'trees', message: 'Add at least 1.' },
    ]);
  });

  it('accepts the minimum, and anything when no minimum is set', () => {
    expect(validate(form({ min: 2 }), { trees: [{}, {}] }).ok).toBe(true);
    expect(validate(form({ max: 3 }), {}).ok).toBe(true);
    expect(validate(form({ min: 0 }), {}).ok).toBe(true);
    expect(validate(form({}), {}).ok).toBe(true);
  });

  it('does not check a group that is hidden', () => {
    const hidden = form({ min: 2 }, { visibleIf: { op: 'eq', left: { ref: 'x' }, right: { value: true } } });
    expect(validate(hidden, { x: false }).ok).toBe(true);
  });

  it('also reports the entries that are wrong, after the count', () => {
    const f = form({ min: 3 });
    (f.questions[0] as unknown as { children: object[] }).children = [
      { id: 'species', type: 'text', label: 'Species', required: true },
    ];
    expect(validate(f, { trees: [{ species: '' }] }).errors.map((e) => e.questionId)).toEqual([
      'trees',
      'trees[0].species',
    ]);
  });

  it('asks for the engine that enforces it, and only for forms that use it', () => {
    expect(requiredEngineVersion(form({ min: 2 }))).toBe(4);
    expect(requiredEngineVersion(form({ max: 2 }))).toBeLessThan(4);
    expect(requiredEngineVersion(form({ min: 0 }))).toBeLessThan(4);
    expect(ENGINE_VERSION).toBeGreaterThanOrEqual(4);
  });
});

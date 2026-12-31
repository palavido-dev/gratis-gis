// SPDX-License-Identifier: AGPL-3.0-or-later
import { defaultQuestion, uniqueQuestionId, type FormSchema } from '@gratis-gis/form-schema';

import { removeFromTreeKeepingIds } from './form-designer-tree';

function form(extra: Record<string, unknown> = {}): FormSchema {
  return {
    id: 'f',
    schemaVersion: 1,
    title: 'F',
    questions: [defaultQuestion('text', 'text_1'), defaultQuestion('text', 'text_2')],
    ...extra,
  } as unknown as FormSchema;
}

describe('a new question does not reuse the id of a removed one', () => {
  it('skips ids the server has retired', () => {
    const f = form({ retiredQuestionIds: ['text_3'] });
    expect(uniqueQuestionId(f, 'text_3')).toBe('text_3_2');
    expect(uniqueQuestionId(f, 'photo')).toBe('photo');
  });

  it('avoids nothing on a form from before the list existed', () => {
    expect(uniqueQuestionId(form(), 'text_3')).toBe('text_3');
  });

  it('adds a question removed in this session, and everything inside a removed group', () => {
    const group = { ...defaultQuestion('group', 'g'), children: [defaultQuestion('text', 'inner')] };
    const f = { ...form(), questions: [defaultQuestion('text', 'text_1'), group] } as unknown as FormSchema;
    const next = removeFromTreeKeepingIds(f, 'g');
    expect((next as unknown as { retiredQuestionIds: string[] }).retiredQuestionIds.sort()).toEqual(['g', 'inner']);
    expect(uniqueQuestionId(next, 'inner')).toBe('inner_2');
    expect(next.questions.map((q) => q.id)).toEqual(['text_1']);
  });

  it('keeps the ids already retired', () => {
    const f = form({ retiredQuestionIds: ['old'] });
    const next = removeFromTreeKeepingIds(f, 'text_2');
    expect((next as unknown as { retiredQuestionIds: string[] }).retiredQuestionIds.sort()).toEqual(['old', 'text_2']);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import { importXlsForm, markLogicHandled, unresolvedLogic, type XlsFormWorkbook } from './index.js';

const book = {
  survey: [
    { type: 'text', name: 'code', label: 'Code', relevant: "regex(., '^[0-9]+$')", constraint: '${code} mod 2 = 0' },
    { type: 'integer', name: 'n', label: 'N', constraint: '. >= 0' },
  ],
  choices: [],
  settings: [],
} as unknown as XlsFormWorkbook;

describe('unresolved imported logic', () => {
  const { schema } = importXlsForm(book, { itemId: 'f' });

  it('lists what the import could not carry, with reason and effect', () => {
    const list = unresolvedLogic(schema);
    expect(list.map((l) => [l.questionId, l.column])).toEqual([['code', 'relevant'], ['code', 'constraint']]);
    expect(list[0]!.reason).toBeTruthy();
    expect(list[0]!.effect).toBe('The question stays visible.');
  });

  it('counts nothing for a form with no imported logic', () => {
    expect(unresolvedLogic({ ...schema, questions: [{ id: 'a', type: 'text', label: 'A' } as never] })).toEqual([]);
  });

  it('stops counting a piece once the author writes the rule', () => {
    const written = {
      ...schema,
      questions: schema.questions.map((q) =>
        q.id === 'code' ? ({ ...q, visibleIf: { op: 'eq', left: { value: 1 }, right: { value: 1 } } } as never) : q,
      ),
    };
    expect(unresolvedLogic(written).map((l) => l.column)).toEqual(['constraint']);
  });

  it('marking a piece handled keeps the text but stops counting it', () => {
    const next = markLogicHandled(schema, 'code', 'constraint');
    expect(unresolvedLogic(next).map((l) => l.column)).toEqual(['relevant']);
    const meta = next.questions[0]!.meta as { xlsformHandled: Record<string, string> };
    expect(meta.xlsformHandled.constraint).toContain('mod');
    expect(markLogicHandled(next, 'code', 'relevant') && unresolvedLogic(markLogicHandled(next, 'code', 'relevant'))).toEqual([]);
  });
});

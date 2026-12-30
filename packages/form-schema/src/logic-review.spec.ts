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

describe('what the review list must not miss', () => {
  const wb2 = {
    survey: [
      { type: 'text', name: 'id', label: 'Id' },
      { type: 'calculate', name: 'band', label: 'Band', calculation: "pulldata('f', 'b', 'k', ${id})", required: 'yes' },
      { type: 'text', name: 'why', label: 'Why', required: 'yes', relevant: "regex(., '[0-9]+')" },
      { type: 'begin_group', name: 'g', label: 'G', relevant: "regex(., '[0-9]+')" },
      { type: 'text', name: 'inner', label: 'Inner', required: 'yes' },
      { type: 'end_group', name: 'g' },
    ],
    choices: [],
    settings: [],
  } as unknown as XlsFormWorkbook;
  const { schema } = importXlsForm(wb2, { itemId: 'f' });

  it('lists a calculation that did not carry on a calculate question', () => {
    expect(unresolvedLogic(schema).some((l) => l.questionId === 'band' && l.column === 'calculation')).toBe(true);
  });

  it('lists required switched off, and stops when the author turns it back on', () => {
    const cols = unresolvedLogic(schema).filter((l) => l.column === 'required').map((l) => l.questionId).sort();
    expect(cols).toEqual(['band', 'inner', 'why']);
    const on = {
      ...schema,
      questions: schema.questions.map((q) => (q.id === 'why' ? ({ ...q, required: true } as never) : q)),
    };
    expect(unresolvedLogic(on).some((l) => l.questionId === 'why' && l.column === 'required')).toBe(false);
  });
});

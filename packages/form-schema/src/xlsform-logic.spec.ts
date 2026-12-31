// SPDX-License-Identifier: AGPL-3.0-or-later
import { evaluateFormState, importXlsForm, requiredEngineVersion, validate, type Question, type XlsFormWorkbook } from './index.js';

const wb = (survey: Array<Record<string, string>>, choices: Array<Record<string, string>> = [], extra: Partial<XlsFormWorkbook> = {}): XlsFormWorkbook =>
  ({ survey, choices, settings: [], ...extra }) as unknown as XlsFormWorkbook;

const find = (qs: Question[], id: string): Question => {
  for (const q of qs) {
    if (q.id === id) return q;
    const kids = (q as { children?: Question[] }).children;
    if (kids) { try { return find(kids, id); } catch { /* keep looking */ } }
  }
  throw new Error(`no ${id}`);
};

describe('XLSForm import carries logic over', () => {
  const book = wb([
    { type: 'integer', name: 'age', label: 'Age', constraint: '. >= 0 and . <= 120', constraint_message: 'Enter a real age' },
    { type: 'select_one yn', name: 'drives', label: 'Drives?', relevant: '${age} >= 16' },
    { type: 'text', name: 'plate', label: 'Plate', required: 'yes', relevant: "${drives} = 'yes'" },
    { type: 'calculate', name: 'band', label: 'Band', calculation: "if(${age} >= 18, 'adult', 'minor')" },
  ], [{ list_name: 'yn', name: 'yes', label: 'Yes' }, { list_name: 'yn', name: 'no', label: 'No' }]);

  it('turns relevant, constraint and calculation into working rules', () => {
    const out = importXlsForm(book, { itemId: 'f' });
    expect(out.logic.every((l) => l.status === 'carried')).toBe(true);
    expect(out.warnings).toEqual([]);
    const f = out.schema;
    expect(validate(f, { age: 200 }).errors.map((e) => e.message)).toContain('Enter a real age');
    expect(validate(f, { age: 40 }).ok).toBe(true);
    const state = (r: Record<string, unknown>) => Object.fromEntries(evaluateFormState(f, r).questions.map((q) => [q.id, q.visible]));
    expect(state({ age: 10 }).drives).toBe(false);
    expect(state({ age: 20 }).drives).toBe(true);
    expect(state({ age: 20, drives: 'yes' }).plate).toBe(true);
    // An unanswered age must not show the question (XPath reads it as not >= 16).
    expect(state({}).drives).toBe(false);
  });

  it('lists what it cannot carry, keeps the text, and never leaves a question unsubmittable', () => {
    const out = importXlsForm(
      wb([
        { type: 'text', name: 'code', label: 'Code', required: 'yes', relevant: "regex(., '[0-9]+')" },
        { type: 'text', name: 'owner', label: 'Owner', required: 'yes', calculation: "pulldata('people', 'name', 'id', ${code})" },
        { type: 'integer', name: 'n', label: 'N', constraint: '${n} mod 2 = 0' },
      ]),
      { itemId: 'f' },
    );
    expect(out.logic.filter((l) => l.status === 'not-carried' && l.column !== 'required').map((l) => l.column)).toEqual(['relevant', 'calculation', 'constraint']);
    const code = find(out.schema.questions, 'code') as unknown as Record<string, unknown>;
    expect(code.visibleIf).toBeUndefined();
    expect(code.required).toBe(false);
    expect((code.meta as { xlsform: Record<string, string> }).xlsform.relevant).toContain('regex');
    expect(out.logic.find((l) => l.column === 'calculation')!.reason).toMatch(/CSV file/);
    expect(out.logic.filter((l) => l.column === 'required').length).toBe(2);
    expect(out.warnings.join('\n')).toMatch(/Required was turned off/);
  });

  it('turns required off inside a section whose visibility rule was not carried', () => {
    const out = importXlsForm(
      wb([
        { type: 'begin_group', name: 'g', label: 'G', relevant: "regex(${x}, 'a')" },
        { type: 'text', name: 'x', label: 'X', required: 'yes' },
        { type: 'end_group' },
      ]),
      { itemId: 'f' },
    );
    expect((find(out.schema.questions, 'x') as unknown as { required: unknown }).required).toBe(false);
  });

  it('carries an expression-valued required', () => {
    const out = importXlsForm(
      wb([
        { type: 'select_one yn', name: 'a', label: 'A' },
        { type: 'text', name: 'why', label: 'Why', required: "${a} = 'no'" },
      ], [{ list_name: 'yn', name: 'yes', label: 'Yes' }, { list_name: 'yn', name: 'no', label: 'No' }]),
      { itemId: 'f' },
    );
    expect(validate(out.schema, { a: 'no' }).errors.map((e) => e.questionId)).toEqual(['why']);
    expect(validate(out.schema, { a: 'yes' }).ok).toBe(true);
  });

  const cascade = wb(
    [
      { type: 'select_one states', name: 'state', label: 'State' },
      { type: 'select_one counties', name: 'county', label: 'County', choice_filter: 'state=${state}' },
    ],
    [
      { list_name: 'states', name: 'tx', label: 'Texas' },
      { list_name: 'states', name: 'la', label: 'Louisiana' },
      { list_name: 'counties', name: 'harris', label: 'Harris', state: 'tx' },
      { list_name: 'counties', name: 'orleans', label: 'Orleans', state: 'la' },
    ],
  );

  it('holds list narrowing back until clients can show it, and says so', () => {
    const out = importXlsForm(cascade, { itemId: 'f' });
    const c = find(out.schema.questions, 'county') as unknown as { choiceFilter?: unknown; choices: Array<{ values?: unknown }> };
    expect(c.choiceFilter).toBeUndefined();
    expect(c.choices[0]!.values).toBeUndefined();
    expect(out.logic.find((l) => l.column === 'choice_filter')).toMatchObject({ status: 'not-carried', effect: 'The list shows every choice.' });
    expect(requiredEngineVersion(out.schema)).toBeLessThan(1000);
  });

  it('carries list narrowing when asked to', () => {
    const out = importXlsForm(cascade, { itemId: 'f', narrowLists: true });
    const c = find(out.schema.questions, 'county') as unknown as { choiceFilter: unknown; choices: Array<{ values: Record<string, string> }> };
    expect(c.choiceFilter).toEqual({ rules: [{ column: 'state', source: 'state' }] });
    expect(c.choices.map((x) => x.values.state)).toEqual(['tx', 'la']);
    const state = evaluateFormState(out.schema, { state: 'tx' }).questions.find((q) => q.id === 'county')!;
    expect(state.allowedChoices).toEqual([0]);
  });

  it('reads the external_choices sheet for select_one_external', () => {
    const out = importXlsForm(
      wb(
        [
          { type: 'select_one states', name: 'state', label: 'State' },
          { type: 'select_one_external counties', name: 'county', label: 'County', choice_filter: 'state=${state}' },
        ],
        [{ list_name: 'states', name: 'tx', label: 'Texas' }],
        { external_choices: [{ list_name: 'counties', name: 'harris', label: 'Harris', state: 'tx' }] },
      ),
      { itemId: 'f', narrowLists: true },
    );
    const c = find(out.schema.questions, 'county') as unknown as { choices: Array<{ value: string }>; choiceFilter: unknown };
    expect(c.choices.map((x) => x.value)).toEqual(['harris']);
    expect(c.choiceFilter).toBeDefined();
  });

  it('accepts filter shapes: or empty, and, selected', () => {
    const lists = [{ list_name: 'a', name: '1', label: '1', s: 'x', t: 'y' }];
    const mk = (f: string) =>
      importXlsForm(
        wb(
          [
            { type: 'select_one a', name: 's', label: 'S' },
            { type: 'select_multiple a', name: 't', label: 'T' },
            { type: 'select_one a', name: 'u', label: 'U', choice_filter: f },
          ],
          lists,
        ),
        { itemId: 'f', narrowLists: true },
      ).logic.find((l) => l.column === 'choice_filter')!.status;
    expect(mk("s=${s} or s=''")).toBe('carried');
    expect(mk('s=${s} and t=${t}')).toBe('carried');
    expect(mk('selected(${t}, t)')).toBe('carried');
    expect(mk('s=${s} or t=${t}')).toBe('not-carried');
    expect(mk('starts-with(s, "a")')).toBe('not-carried');
  });
});

describe('review fixes: values the import did not carry', () => {
  it('refuses a rule that reads a calculation that was not carried, and chains of them', () => {
    const out = importXlsForm(
      wb([
        { type: 'text', name: 'id', label: 'Id' },
        { type: 'calculate', name: 'band', label: 'Band', calculation: "pulldata('f', 'b', 'k', ${id})" },
        { type: 'calculate', name: 'band2', label: 'Band 2', calculation: "if(${band} = 'x', 'a', 'b')" },
        { type: 'text', name: 'note', label: 'Note', relevant: "${band} = 'high'" },
        { type: 'text', name: 'note2', label: 'Note 2', relevant: "${band2} = 'a'" },
      ]),
      { itemId: 'f' },
    );
    const note = find(out.schema.questions, 'note') as unknown as Record<string, unknown>;
    const note2 = find(out.schema.questions, 'note2') as unknown as Record<string, unknown>;
    expect(note.visibleIf).toBeUndefined();
    expect(note2.visibleIf).toBeUndefined();
    expect(out.logic.find((l) => l.questionId === 'note')!.reason).toMatch(/cannot be relied on/);
    expect(out.logic.find((l) => l.questionId === 'band2' && l.column === 'calculation')!.status).toBe('not-carried');
  });

  it('keeps required off when required is itself an expression, on a question and inside a section', () => {
    const out = importXlsForm(
      wb([
        { type: 'integer', name: 'n', label: 'N' },
        { type: 'text', name: 'q', label: 'Q', required: '${n} > 3', relevant: 'regex(., "a")' },
        { type: 'begin_group', name: 'g', label: 'G', relevant: 'regex(., "b")' },
        { type: 'text', name: 'inner', label: 'Inner', required: '${n} > 3' },
        { type: 'end_group', name: 'g' },
      ]),
      { itemId: 'f' },
    );
    expect((find(out.schema.questions, 'q') as unknown as { required: unknown }).required).toBe(false);
    expect((find(out.schema.questions, 'inner') as unknown as { required: unknown }).required).toBe(false);
  });

  it('refuses text comparisons on types it has not proven', () => {
    const out = importXlsForm(
      wb([
        { type: 'geopoint', name: 'gp', label: 'GP' },
        { type: 'time', name: 'tm', label: 'T' },
        { type: 'text', name: 'a', label: 'A', relevant: "${gp} = 'x'" },
        { type: 'text', name: 'b', label: 'B', relevant: "${tm} = '10:00'" },
      ]),
      { itemId: 'f' },
    );
    expect(out.logic.filter((l) => l.status === 'not-carried' && l.column === 'relevant').length).toBe(2);
  });

  it('survives hostile cells and lists untranslated triggers', () => {
    const deep = `${'('.repeat(100000)}1${')'.repeat(100000)} = 1`;
    const long = `${'${n} = 1 or '.repeat(1000)}\${n} = 2`;
    const out = importXlsForm(
      wb([
        { type: 'integer', name: 'n', label: 'N', trigger: '${m}' },
        { type: 'text', name: 'a', label: 'A', relevant: deep },
        { type: 'text', name: 'b', label: 'B', relevant: long },
      ]),
      { itemId: 'f' },
    );
    expect(out.logic.find((l) => l.questionId === 'a')!.reason).toMatch(/too long or too deeply/i);
    expect(out.logic.find((l) => l.questionId === 'b')!.reason).toMatch(/too long or too deeply/i);
    expect(out.logic.find((l) => l.column === 'trigger')!.status).toBe('not-carried');
  });
});

describe('regex() in constraints', () => {
  it('carries an anchored pattern and rejects with the right answers', () => {
    const out = importXlsForm(
      wb([
        { type: 'text', name: 'zip', label: 'Zip', constraint: "regex(., '^[0-9]{5}$')", constraint_message: 'Five digits' },
        { type: 'text', name: 'loose', label: 'Loose', constraint: "regex(., '[0-9]{5}')" },
      ]),
      { itemId: 'f' },
    );
    expect(out.logic.find((l) => l.questionId === 'zip')!.status).toBe('carried');
    expect(out.logic.find((l) => l.questionId === 'loose')!.status).toBe('not-carried');
    expect(validate(out.schema, { zip: '12345' }).ok).toBe(true);
    expect(validate(out.schema, { zip: '1234' }).errors.map((e) => e.message)).toContain('Five digits');
    expect(validate(out.schema, { zip: '123456' }).ok).toBe(false);
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FormSchema, Question } from '@gratis-gis/form-schema';
import { buildVoiceCard, cardPhrases, exampleNumber, numberWords, spokenOf, MAX_CHOICES, type VoiceCard } from './voice-card';
import { VoiceRules, parseNumber, matchPick, type RuleField } from './voice-rules';

const form = (questions: unknown[]): Pick<FormSchema, 'title' | 'questions'> => ({
  title: 'Transect',
  questions: questions as Question[],
});

const choice = (label: string) => ({ value: label.toLowerCase(), label });

describe('spokenOf', () => {
  it('matches the phones: lowercase, punctuation gone', () => {
    expect(spokenOf('Cover (%)')).toBe('cover');
    expect(spokenOf('  Tree  height, m ')).toBe('tree height m');
  });
});

describe('numberWords', () => {
  it('says numbers the way the phones parse them', () => {
    expect(numberWords(0)).toBe('zero');
    expect(numberWords(40)).toBe('forty');
    expect(numberWords(45)).toBe('forty five');
    expect(numberWords(105)).toBe('one hundred five');
    expect(numberWords(2.5)).toBe('two point five');
    expect(numberWords(1500)).toBe('1500');
  });
});

describe('exampleNumber', () => {
  it('stays inside the range', () => {
    expect(exampleNumber('integer', 0, 100)).toBe(40);
    expect(exampleNumber('integer', 0, 10)).toBe(3);
    expect(exampleNumber('integer', 500, 900)).toBe(500);
    expect(exampleNumber('number', 0, 1)).toBe(0.5);
    expect(exampleNumber('number')).toBe(2.5);
  });
  it('gives nothing when no non-negative value fits', () => {
    expect(exampleNumber('integer', -10, -1)).toBeNull();
  });
});

describe('buildVoiceCard', () => {
  it('lists the voice questions in form order with examples', () => {
    const card = buildVoiceCard(
      form([
        { id: 'species', type: 'select-one', label: 'Species', choices: [choice('Coyote brush'), choice('Toyon')] },
        { id: 'cover', type: 'number', label: 'Cover', min: 0, max: 100 },
        { id: 'count', type: 'integer', label: 'Count' },
        { id: 'flowering', type: 'boolean', label: 'Flowering' },
        { id: 'note', type: 'text', label: 'Note' },
      ]),
    );
    expect(card.fields.map((f) => f.spoken)).toEqual(['species', 'cover', 'count', 'flowering', 'note']);
    expect(card.fields[0]).toMatchObject({ kind: 'pick', choices: ['Coyote brush', 'Toyon'], example: 'species coyote brush' });
    expect(card.fields[1]).toMatchObject({ range: '0 to 100', example: 'cover two point five' });
    expect(card.fields[2]).toMatchObject({ range: 'whole number', example: 'count forty' });
    expect(card.fields[3]).toMatchObject({ example: 'flowering yes' });
    expect(card.fields[4]).toMatchObject({ kind: 'text', example: 'note' });
    expect(card.byTouch).toEqual([]);
  });

  it('leaves out what the phones leave on the screen, and says so', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'number', label: 'Area', calculate: 'x' },
        { id: 'b', type: 'text', label: 'Locked', readOnly: true },
        { id: 'c', type: 'text', label: 'Gone', visible: false },
        { id: 'd', type: 'photo', label: 'Photo' },
        { id: 'e', type: 'date', label: 'Seen on' },
        { id: 'f', type: 'email', label: 'Email' },
        { id: 'g', type: 'select-many', label: 'Threats', choices: [choice('Fire')] },
        { id: 'h', type: 'slider', label: 'Vigor' },
        { id: 'i', type: 'note', label: 'Read this first' },
        { id: 'j', type: 'geopoint', label: 'Where' },
        { id: 'k', type: 'group', label: 'Visits', repeat: { min: 0 }, children: [{ id: 'k1', type: 'text', label: 'Visit note' }] },
        { id: 'l', type: 'select-one', label: 'Empty list', choices: [] },
      ]),
    );
    expect(card.fields).toEqual([]);
    expect(card.byTouch).toEqual(['Photo', 'Seen on', 'Email', 'Threats', 'Vigor', 'Visits', 'Empty list']);
  });

  it('reads into plain groups, not into repeating ones', () => {
    const card = buildVoiceCard(
      form([{ id: 'g', type: 'group', label: 'Plant', children: [{ id: 'h', type: 'integer', label: 'Height' }] }]),
    );
    expect(card.fields.map((f) => f.spoken)).toEqual(['height']);
  });

  it('drops both of two questions that sound the same', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'text', label: 'Notes' },
        { id: 'b', type: 'text', label: 'notes!' },
        { id: 'c', type: 'integer', label: 'Count' },
      ]),
    );
    expect(card.fields.map((f) => f.spoken)).toEqual(['count']);
    expect(card.byTouch).toEqual(['Notes', 'notes!']);
  });

  it('marks a question that only shows for some answers', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'boolean', label: 'Dead' },
        { id: 'b', type: 'text', label: 'Cause', visibleIf: { op: 'eq' } },
      ]),
    );
    expect(card.fields.map((f) => f.sometimes)).toEqual([false, true]);
  });

  it('does not offer a pick entry that sounds like a command', () => {
    const card = buildVoiceCard(
      form([{ id: 's', type: 'select-one', label: 'Status', choices: [choice('Open'), choice('Done'), choice('Note'), choice('Closed')] }]),
    );
    expect(card.fields[0]!.choices).toEqual(['Open', 'Closed']);
    expect(card.fields[0]!.unsayable).toEqual(['Done', 'Note']);
  });

  it('caps a long list and counts the rest', () => {
    const many = Array.from({ length: MAX_CHOICES + 6 }, (_, i) => choice(`Species ${i}`));
    const card = buildVoiceCard(form([{ id: 's', type: 'select-one', label: 'Plant', choices: many }]));
    expect(card.fields[0]!.choices).toHaveLength(MAX_CHOICES);
    expect(card.fields[0]!.moreChoices).toBe(6);
  });
});

const field = (id: string, label: string, kind: RuleField['kind'], extra: Partial<RuleField> = {}): RuleField => ({
  id, label, spoken: spokenOf(label), kind, choices: [], ...extra,
});

describe('the copy of the phones rules (voice-rules.ts)', () => {
  const rules = new VoiceRules([
    field('species', 'Species', 'pick', { choices: ['Coyote brush', 'Toyon'].map((l) => ({ label: l, value: l })) }),
    field('cover', 'Cover', 'number', { min: 0, max: 100 }),
    field('count', 'Count', 'integer'),
    field('flowering', 'Flowering', 'yesno'),
    field('note', 'Note', 'text'),
  ]);
  it('parses what the help page promises', () => {
    expect(rules.parse('point')).toEqual([{ type: 'newPoint' }]);
    expect(rules.parse('cover forty')).toMatchObject([{ type: 'answer', fieldId: 'cover', value: 40 }]);
    expect(rules.parse('cover two point five')).toMatchObject([{ type: 'answer', value: 2.5 }]);
    expect(rules.parse('species coyote brush cover forty')).toHaveLength(2);
    expect(rules.parse('flowering yes')).toMatchObject([{ value: true }]);
    expect(rules.parse('scratch that')).toEqual([{ type: 'undo' }]);
    expect(rules.parse('read back')).toEqual([{ type: 'repeat' }]);
  });
  it('does not take a bare yes, and sends a bare number to the first empty number question', () => {
    expect(rules.parse('yes')[0]).toMatchObject({ type: 'unrecognized' });
    expect(rules.parse('forty')).toMatchObject([{ fieldId: 'cover', value: 40, assumed: true }]);
  });
  it('parses numbers strictly', () => {
    expect(parseNumber(['forty', 'five'])).toBe(45);
    expect(parseNumber(['forty', 'forty'])).toBeNull();
    expect(parseNumber(['one', 'hundred', 'and', 'five'])).toBe(105);
    expect(matchPick('toyon', ['coyote brush', 'toyon']).kind).toBe('hit');
  });
});

describe('phrases the card must not print (review of PR 2470)', () => {
  it('M1: a choice with a command word or "point" inside is unsayable and never the example', () => {
    const card = buildVoiceCard(
      form([
        {
          id: 'site', type: 'select-one', label: 'Site',
          choices: [choice('Point Reyes'), choice('Done Ridge'), choice('Save Creek'), choice('Read Back Hill'), choice('Oak Grove')],
        },
      ]),
    );
    const f = card.fields[0]!;
    expect(f.choices).toEqual(['Oak Grove']);
    expect(f.unsayable).toEqual(['Point Reyes', 'Done Ridge', 'Save Creek', 'Read Back Hill']);
    expect(f.example).toBe('site oak grove');
  });

  it('M1: a choice holding another field name is unsayable, including its plural', () => {
    const card = buildVoiceCard(
      form([
        { id: 'cover', type: 'number', label: 'Cover' },
        { id: 'cond', type: 'select-one', label: 'Condition', choices: [choice('Poor cover'), choice('Poor covers'), choice('Good')] },
      ]),
    );
    const f = card.fields.find((x) => x.id === 'cond')!;
    expect(f.choices).toEqual(['Good']);
    expect(f.unsayable).toEqual(['Poor cover', 'Poor covers']);
  });

  it('M1: a form where every entry is unsayable leaves the question to the screen', () => {
    const card = buildVoiceCard(form([{ id: 's', type: 'select-one', label: 'Site', choices: [choice('Point A'), choice('Done B')] }]));
    expect(card.fields).toEqual([]);
    expect(card.byTouch).toEqual(['Site']);
  });

  it('M2: fields the phones confuse (one letter off, or a plural) are both left to the screen', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'number', label: 'Cover' },
        { id: 'b', type: 'number', label: 'Clover' },
        { id: 'c', type: 'integer', label: 'Stem' },
        { id: 'd', type: 'integer', label: 'Stems' },
        { id: 'e', type: 'integer', label: 'Count' },
      ]),
    );
    expect(card.fields.map((f) => f.spoken)).toEqual(['count']);
    expect(card.byTouch).toEqual(['Cover', 'Clover', 'Stem', 'Stems']);
  });

  it('S1: a read-only question still counts when the phones look for two with the same name', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'text', label: 'Species', readOnly: true },
        { id: 'b', type: 'select-one', label: 'Species', choices: [choice('Toyon')] },
      ]),
    );
    expect(card.fields).toEqual([]);
    expect(card.byTouch).toEqual(['Species']);
  });

  it('S1: an expression for read-only means "only when it applies", not always sayable', () => {
    const card = buildVoiceCard(form([{ id: 'a', type: 'text', label: 'Cause', readOnly: { op: 'eq' } }]));
    expect(card.fields[0]!.sometimes).toBe(true);
  });

  it('S3: prints the words to say when they differ from the label', () => {
    const card = buildVoiceCard(
      form([
        { id: 'a', type: 'number', label: 'D.B.H.' },
        { id: 'b', type: 'number', label: 'Cover (%)' },
        { id: 'c', type: 'integer', label: 'Count' },
      ]),
    );
    expect(card.fields.map((f) => f.sayAs)).toEqual(['d b h', '', '']);
  });

  it('S4: marks choices that hold a digit', () => {
    const card = buildVoiceCard(form([{ id: 'z', type: 'select-one', label: 'Plot', choices: [choice('Zone 2'), choice('North')] }]));
    expect(card.fields[0]!.numberChoices).toEqual(['Zone 2']);
  });

  it('S6: marks required questions', () => {
    const card = buildVoiceCard(form([{ id: 'a', type: 'integer', label: 'Count', required: true }, { id: 'b', type: 'integer', label: 'Stems' }]));
    expect(card.fields.map((f) => f.required)).toEqual([true, false]);
  });

  it('Nit: a range over 999 says to use digits', () => {
    const card = buildVoiceCard(form([{ id: 'a', type: 'integer', label: 'Stems', min: 1000, max: 5000 }]));
    expect(card.fields[0]!.range).toContain('say the digits');
    expect(card.fields[0]!.example).toBe('stems 1000');
  });
});

describe('every phrase on a printed card works when the phones hear it', () => {
  const awkward = form([
    { id: 'site', type: 'select-one', label: 'Site', choices: [choice('Point Reyes'), choice('Done Ridge'), choice('Oak Grove'), choice('Zone 2'), choice('Oak')] },
    { id: 'species', type: 'select-one', label: 'Species', choices: ['Coyote brush', 'Toyon', 'Poison oak', 'Bare ground'].map(choice) },
    { id: 'cond', type: 'select-one', label: 'Condition', choices: [choice('Poor cover'), choice('Healthy'), choice('Dead')] },
    { id: 'cover', type: 'number', label: 'Cover (%)', min: 0, max: 100 },
    { id: 'clover', type: 'number', label: 'Clover' },
    { id: 'dbh', type: 'number', label: 'D.B.H.', min: 0, max: 300 },
    { id: 'stems', type: 'integer', label: 'Stems', min: 1000, max: 5000 },
    { id: 'count', type: 'integer', label: 'Count' },
    { id: 'pc', type: 'integer', label: 'Point count' },
    { id: 'flowering', type: 'boolean', label: 'Flowering' },
    { id: 'notes', type: 'text', label: 'Notes' },
    { id: 'photo', type: 'photo', label: 'Photo' },
  ]);

  function check(card: VoiceCard, source: typeof awkward) {
    const all: RuleField[] = [];
    const walk = (qs: unknown[]) => {
      for (const q of qs as Array<{ id: string; type: string; label: string; choices?: Array<{ label: string; value: string }>; min?: number; max?: number }>) {
        const kind = q.type === 'select-one' ? 'pick' : q.type === 'boolean' ? 'yesno' : q.type === 'text' ? 'text' : q.type === 'number' ? 'number' : q.type === 'integer' ? 'integer' : null;
        if (kind) all.push(field(q.id, q.label, kind, { choices: q.choices ?? [], min: q.min, max: q.max }));
      }
    };
    walk(source.questions);
    const rules = new VoiceRules(all);
    const phrases = cardPhrases(card);
    expect(phrases.length).toBeGreaterThan(0);
    for (const p of phrases) {
      const cmds = rules.parse(p.phrase);
      // Exactly one answer, to the field it is printed under, and nothing else (no new point, no save).
      expect({ phrase: p.phrase, cmds: cmds.map((c) => c.type) }).toEqual({ phrase: p.phrase, cmds: ['answer'] });
      expect(cmds[0]).toMatchObject({ type: 'answer', fieldId: p.fieldId });
      if (p.choice !== undefined) {
        const f = all.find((x) => x.id === p.fieldId)!;
        expect((cmds[0] as { choiceIndex: number }).choiceIndex).toBe(f.choices.findIndex((c) => c.label === p.choice));
      }
      if (p.value !== undefined) expect((cmds[0] as { value: unknown }).value).toBe(p.value);
    }
  }

  it('the awkward form', () => {
    const card = buildVoiceCard(awkward);
    check(card, awkward);
    // What the card keeps and what it gives up, spelled out.
    expect(card.fields.find((f) => f.id === 'site')!.choices).toEqual(['Oak Grove', 'Zone 2', 'Oak']);
    expect(card.byTouch).toEqual(expect.arrayContaining(['Clover', 'Photo']));
  });

  it("the card's own phrases include the demo transect", () => {
    const transect = form([
      { id: 'species', type: 'select-one', label: 'Species', choices: ['Coyote brush', 'California sagebrush', 'Black sage', 'Deerweed', 'Toyon', 'Laurel sumac', 'Poison oak', 'Bare ground'].map(choice) },
      { id: 'cover', type: 'number', label: 'Cover', min: 0, max: 100 },
      { id: 'height', type: 'number', label: 'Height' },
      { id: 'count', type: 'integer', label: 'Count' },
      { id: 'condition', type: 'select-one', label: 'Condition', choices: ['Healthy', 'Stressed', 'Dead'].map(choice) },
      { id: 'flowering', type: 'boolean', label: 'Flowering' },
      { id: 'note', type: 'text', label: 'Note' },
    ]);
    const card = buildVoiceCard(transect);
    expect(card.fields).toHaveLength(7);
    check(card, transect);
  });
});

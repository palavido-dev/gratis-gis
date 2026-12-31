// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VoiceRules, parseNumber, spokenOf, type Command, type RuleField } from './voice-rules';

/**
 * The cases in tools/voice-cases/voice-cases.json are the ones both phones run too. They keep this copy of the
 * voice rules (which decides what the printed voice card may say) from drifting away from the phones.
 */
interface SharedCase {
  name: string;
  say: string;
  filled?: string[];
  answers?: string[];
  types?: string[];
  rejected?: boolean;
  assumed?: boolean;
  noteText?: string;
  reasonStartsWith?: string;
}
interface Shared {
  form: { questions: Array<{ id: string; type: string; label: string; min?: number; max?: number; calculate?: string; choices?: Array<{ value: string; label: string }> }> };
  vocabulary: string[];
  vocabularies: Array<{ name: string; questions: Shared['form']['questions']; offered: string[] }>;
  numbers: Array<{ words: string[]; value: number | null }>;
  cases: SharedCase[];
}

const shared = JSON.parse(readFileSync(join(__dirname, '../../../../tools/voice-cases/voice-cases.json'), 'utf8')) as Shared;

const KIND: Record<string, RuleField['kind']> = {
  'select-one': 'pick', number: 'number', integer: 'integer', boolean: 'yesno', text: 'text', multiline: 'text', regex: 'text',
};
const fieldsOf = (questions: Shared['form']['questions']): RuleField[] =>
  questions
    .filter((q) => KIND[q.type] && q.calculate === undefined)
    .map((q) => ({ id: q.id, label: q.label, spoken: spokenOf(q.label), kind: KIND[q.type]!, choices: q.choices ?? [], min: q.min, max: q.max }));
const rules = new VoiceRules(fieldsOf(shared.form.questions));

const answerText = (c: Command) => (c.type === 'answer' ? `${c.fieldId}=${String(c.value)}` : null);

describe('shared voice cases', () => {
  it('offers the same questions as the phones', () => {
    expect(rules.fields.map((f) => f.id)).toEqual(shared.vocabulary);
  });

  it.each(shared.vocabularies.map((v) => [v.name, v] as const))('vocabulary: %s', (_name, v) => {
    expect(new VoiceRules(fieldsOf(v.questions)).fields.map((f) => f.id)).toEqual(v.offered);
  });

  it.each(shared.numbers.map((n) => [n.words.join(' '), n] as const))('number: %s', (_name, n) => {
    expect(parseNumber(n.words)).toBe(n.value);
  });

  it.each(shared.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const out = rules.parse(c.say, c.filled ?? []);
    if (c.answers) expect(out.map(answerText).filter((x) => x !== null)).toEqual(c.answers);
    if (c.types) expect(out.map((x) => x.type)).toEqual(c.types);
    if (c.noteText !== undefined) expect(out.find((x) => x.type === 'note')).toMatchObject({ text: c.noteText });
    if (c.rejected) {
      expect(out.some((x) => x.type === 'answer')).toBe(false);
      expect(out.some((x) => x.type === 'unrecognized')).toBe(true);
      if (c.reasonStartsWith) {
        expect((out.find((x) => x.type === 'unrecognized') as { reason: string }).reason.startsWith(c.reasonStartsWith)).toBe(true);
      }
    }
    if (c.assumed) expect(out[0]).toMatchObject({ type: 'answer', assumed: true });
  });
});

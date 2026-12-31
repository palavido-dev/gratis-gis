// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * A copy of the phones' voice parsing rules, in TypeScript, so the printable voice card can check every phrase
 * it prints and the tests can run those phrases through the same rules. It is a port of the Android code in
 * clients/android/feature/forms/.../voice (VoiceParser.kt, PickMatcher.kt, SpokenNumbers.kt, VoiceVocabulary.kt);
 * the iPhone files are line for line the same. It is NOT used by either phone. When a phone rule changes, change
 * this file and the card follows (and voice-card.spec.ts says where the card now prints something that fails).
 */

export type VoiceKind = 'number' | 'integer' | 'pick' | 'yesno' | 'text';

export interface RuleChoice {
  label: string;
  value: string;
}

export interface RuleField {
  id: string;
  label: string;
  /** The label lowercased with punctuation gone: what a person says to name it. */
  spoken: string;
  kind: VoiceKind;
  choices: RuleChoice[];
  min?: number | undefined;
  max?: number | undefined;
}

export type Command =
  | { type: 'newPoint' }
  | { type: 'answer'; fieldId: string; value: string | number | boolean; choiceIndex?: number; assumed: boolean }
  | { type: 'undo' }
  | { type: 'repeat' }
  | { type: 'done' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'note'; text: string }
  | { type: 'unrecognized'; text: string; reason: string };

export function spokenOf(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// ---------------------------------------------------------------------------------------------- PickMatcher

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

function score(heard: string, option: string): number {
  if (heard === option) return 1.0;
  if (option.startsWith(`${heard} `) || option.split(' ').includes(heard)) return 0.9;
  return 1.0 - levenshtein(heard, option) / Math.max(heard.length, option.length);
}

export type PickMatch =
  | { kind: 'hit'; index: number; fuzzy: boolean; score: number }
  | { kind: 'ambiguous'; a: number; b: number }
  | { kind: 'none' };

export function matchPick(heard: string, options: string[], minScore = 0.7): PickMatch {
  const h = heard.toLowerCase().trim();
  if (!h) return { kind: 'none' };
  const scored = options
    .map((o, i) => [i, score(h, o.toLowerCase())] as const)
    .sort((x, y) => y[1] - x[1]);
  const best = scored[0];
  const second = scored[1];
  if (!best || best[1] < minScore) return { kind: 'none' };
  if (second && second[1] >= minScore && best[1] - second[1] < 0.05) return { kind: 'ambiguous', a: best[0], b: second[0] };
  return { kind: 'hit', index: best[0], fuzzy: best[1] < 0.92, score: best[1] };
}

// -------------------------------------------------------------------------------------------- SpokenNumbers

const DIGITS: Record<string, number> = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const HOMOPHONES_NUM: Record<string, number> = { to: 2, too: 2, for: 4, won: 1, ate: 8 };
const PLAIN_NUMBER = /^\d+(\.\d+)?$/;

export function isNumberWord(t: string): boolean {
  return t in DIGITS || t in TEENS || t in TENS || t === 'hundred' || t === 'half' || PLAIN_NUMBER.test(t);
}

function tailValue(t: string[]): number | null {
  if (t.length === 1 && t[0]! in DIGITS) return DIGITS[t[0]!]!;
  if (t.length === 1 && t[0]! in TEENS) return TEENS[t[0]!]!;
  if (t.length === 1 && t[0]! in TENS) return TENS[t[0]!]!;
  if (t.length === 2 && t[0]! in TENS && t[1]! in DIGITS && DIGITS[t[1]!]! >= 1 && DIGITS[t[1]!]! <= 9) {
    return TENS[t[0]!]! + DIGITS[t[1]!]!;
  }
  return null;
}

function wholeInt(tokens: string[]): number | null {
  if (tokens.length === 0) return null;
  if (tokens.length === 1) {
    const t = tokens[0]!;
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    if (t in HOMOPHONES_NUM) return HOMOPHONES_NUM[t]!;
  }
  if (tokens.length >= 2 && tokens.every((t) => t in DIGITS || t === 'oh')) {
    return parseInt(tokens.map((t) => String(DIGITS[t] ?? 0)).join(''), 10);
  }
  let rest = tokens;
  let hundreds = 0;
  const h = rest.indexOf('hundred');
  if (h >= 0) {
    const head = rest.slice(0, h);
    if (head.length === 1 && head[0] === 'a') hundreds = 1;
    else if (head.length === 1 && head[0]! in DIGITS && DIGITS[head[0]!]! >= 1) hundreds = DIGITS[head[0]!]!;
    else return null;
    rest = rest.slice(h + 1);
    if (rest[0] === 'and') rest = rest.slice(1);
    if (rest.length === 0) return hundreds * 100;
  }
  const tail = tailValue(rest);
  return tail === null ? null : hundreds * 100 + tail;
}

export function parseNumber(raw: string[]): number | null {
  let tokens = raw.filter((t) => t !== 'percent');
  if (tokens.length === 0) return null;
  let extra = 0;
  const andIdx = tokens.indexOf('and');
  if (andIdx > 0) {
    const tail = tokens.slice(andIdx + 1);
    if ((tail.length === 2 && tail[0] === 'a' && tail[1] === 'half') || (tail.length === 1 && tail[0] === 'half')) {
      extra = 0.5;
      tokens = tokens.slice(0, andIdx);
    }
  }
  if ((tokens.length === 1 && tokens[0] === 'half') || (tokens.length === 2 && tokens[0] === 'a' && tokens[1] === 'half')) return 0.5;
  const pointIdx = tokens.findIndex((t) => t === 'point' || t === 'dot');
  let result: number;
  if (pointIdx >= 0) {
    const whole = tokens.slice(0, pointIdx);
    const frac = tokens.slice(pointIdx + 1);
    let wholeValue = 0;
    if (whole.length > 0) {
      const w = wholeInt(whole);
      if (w === null) return null;
      wholeValue = w;
    }
    if (frac.length === 0) return null;
    let sb = '';
    for (const f of frac) {
      if (f in DIGITS) sb += DIGITS[f];
      else if (f === 'oh') sb += '0';
      else if (f.length === 1 && /\d/.test(f)) sb += f;
      else return null;
    }
    result = wholeValue + parseFloat(`0.${sb}`);
  } else {
    const single = tokens.length === 1 && PLAIN_NUMBER.test(tokens[0]!) ? tokens[0]! : null;
    if (single !== null) result = parseFloat(single);
    else {
      const w = wholeInt(tokens);
      if (w === null) return null;
      result = w;
    }
  }
  return result + extra;
}

// ------------------------------------------------------------------------------------------------ Parser

const DONE_WORDS = new Set(['done', 'save', 'submit']);
const REPEAT_WORDS = new Set(['repeat', 'reread']);
const COMMAND_WORDS = new Set(['undo', 'scratch', 'pause', 'resume', 'note', ...REPEAT_WORDS, ...DONE_WORDS]);
const HOMOPHONES = new Set(['to', 'too', 'for', 'won', 'ate']);
const YES = new Set(['yes', 'yeah', 'yep', 'present', 'true']);
const NO = new Set(['no', 'nope', 'absent', 'false', 'not present']);
const BARE_MIN = 0.9;

export class VoiceRules {
  readonly fields: RuleField[];
  private readonly choiceWords: Set<string>;
  private readonly fieldPhrases: Array<[string[], RuleField]>;
  private readonly numberFields: RuleField[];

  /** Two questions with the same spoken name are not offered by the phones, so neither is in [fields]. */
  constructor(allFields: RuleField[]) {
    const counts = new Map<string, number>();
    for (const f of allFields) counts.set(f.spoken, (counts.get(f.spoken) ?? 0) + 1);
    this.fields = allFields.filter((f) => counts.get(f.spoken) === 1);
    this.choiceWords = new Set(this.fields.flatMap((f) => f.choices.flatMap((c) => spokenOf(c.label).split(' '))));
    this.fieldPhrases = this.fields
      .map((f) => [f.spoken.split(' '), f] as [string[], RuleField])
      .sort((a, b) => b[0].length - a[0].length);
    this.numberFields = this.fields.filter((f) => f.kind === 'number' || f.kind === 'integer');
  }

  private tokenize(raw: string): string[] {
    return raw
      .toLowerCase()
      .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
      .replace(/(?<=\d),(?=\d)/g, '_comma_')
      .replace(/[,;:!?]/g, ' ')
      .replace(/(?<=\d)%/g, ' percent')
      .replace(/re-read/g, 'reread')
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0);
  }

  private wordMatches(token: string, word: string, fuzzy: boolean): boolean {
    if (token === word) return true;
    if (token === `${word}s`) return true;
    if (!fuzzy || this.choiceWords.has(token) || isNumberWord(token)) return false;
    return token.length >= 5 && word.length >= 5 && levenshtein(token, word) <= 1;
  }

  /** The field a name at position [i] stands for, and how many words it used. Earlier fields win a tie. */
  fieldAt(tokens: string[], i: number, fuzzy: boolean): [RuleField, number] | null {
    for (const [words, f] of this.fieldPhrases) {
      if (i + words.length > tokens.length) continue;
      if (words.every((w, k) => this.wordMatches(tokens[i + k]!, w, fuzzy))) return [f, words.length];
    }
    return null;
  }

  private pointIsDecimal(tokens: string[], i: number): boolean {
    if (tokens[i] !== 'point' || i === 0) return false;
    const afterNumber = isNumberWord(tokens[i - 1]!) || this.endsNumberFieldName(tokens, i);
    if (!afterNumber) return false;
    const last = i + 1 === tokens.length;
    return last || isNumberWord(tokens[i + 1]!);
  }

  private endsNumberFieldName(tokens: string[], i: number): boolean {
    return this.numberFields.some((f) => {
      const w = f.spoken.split(' ');
      return i - w.length >= 0 && tokens.slice(i - w.length, i).join(' ') === w.join(' ');
    });
  }

  /** Does a command, "point" or a field name start at [i]? A value ends there. */
  startsKeyword(tokens: string[], i: number, fuzzy: boolean): boolean {
    const t = tokens[i]!;
    if (this.fieldAt(tokens, i, fuzzy)) return true;
    if (t === 'point' && this.pointIsDecimal(tokens, i)) return false;
    if (t === 'point' || COMMAND_WORDS.has(t) || t === 'notes') return true;
    if (t === 'read' && tokens[i + 1] === 'back') return true;
    if (t === 'read' && tokens[i + 1] === 'it' && tokens[i + 2] === 'back') return true;
    if (t === 'new' && tokens[i + 1] === 'point') return true;
    return false;
  }

  parse(raw: string, filledIn: string[] = []): Command[] {
    const tokens = this.tokenize(raw);
    const out: Command[] = [];
    const filled = new Set(filledIn);
    const add = (c: Command) => {
      if (c.type === 'newPoint' || c.type === 'done') filled.clear();
      else if (c.type === 'answer') filled.add(c.fieldId);
      out.push(c);
    };
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i]!;
      const field = this.fieldAt(tokens, i, true);
      if (field) {
        const [f, len] = field;
        let j = i + len;
        const exactOnly = f.kind === 'text';
        while (j < tokens.length && !this.startsKeyword(tokens, j, !exactOnly)) j++;
        let valueTokens = tokens.slice(i + len, j);
        if (f.kind === 'number' || f.kind === 'integer') {
          let k: number | null = null;
          for (let cut = valueTokens.length - 1; cut >= 1; cut--) {
            if (
              parseNumber(valueTokens.slice(0, cut)) !== null &&
              parseNumber(valueTokens) === null &&
              this.leftoverIsAnswerOrCommand(valueTokens, cut)
            ) {
              k = cut;
              break;
            }
          }
          if (k !== null) {
            j = i + len + k;
            valueTokens = valueTokens.slice(0, k);
          }
        }
        add(this.answer(f, valueTokens, false));
        i = j;
      } else if (t === 'point' && !this.pointIsDecimal(tokens, i)) {
        add({ type: 'newPoint' });
        i++;
      } else if (t === 'new' && tokens[i + 1] === 'point') {
        add({ type: 'newPoint' });
        i += 2;
      } else if (t === 'undo') {
        add({ type: 'undo' });
        i++;
      } else if (t === 'scratch') {
        add({ type: 'undo' });
        i += tokens[i + 1] === 'that' ? 2 : 1;
      } else if (REPEAT_WORDS.has(t)) {
        add({ type: 'repeat' });
        i++;
      } else if (t === 'read' && tokens[i + 1] === 'back') {
        add({ type: 'repeat' });
        i += 2;
      } else if (t === 'read' && tokens[i + 1] === 'it' && tokens[i + 2] === 'back') {
        add({ type: 'repeat' });
        i += 3;
      } else if (DONE_WORDS.has(t)) {
        add({ type: 'done' });
        i++;
      } else if (t === 'pause') {
        add({ type: 'pause' });
        i++;
      } else if (t === 'resume') {
        add({ type: 'resume' });
        i++;
      } else if (t === 'note' || t === 'notes') {
        add({ type: 'note', text: tokens.slice(i + 1).join(' ') });
        i = tokens.length;
      } else {
        const start = i;
        while (i < tokens.length && !this.startsKeyword(tokens, i, true)) i++;
        if (i === start) i++;
        add(this.bare(tokens.slice(start, i), filled));
      }
    }
    return out;
  }

  private leftoverIsAnswerOrCommand(value: string[], cut: number): boolean {
    if (this.startsKeyword(value, cut, true)) return true;
    const text = value.slice(cut).join(' ');
    return this.fields.some(
      (f) => f.kind === 'pick' && matchPick(text, f.choices.map((c) => spokenOf(c.label)), BARE_MIN).kind === 'hit',
    );
  }

  private bare(run: string[], filled: Set<string>): Command {
    const text = run.join(' ');
    const n = run.length === 1 && HOMOPHONES.has(run[0]!) ? null : parseNumber(run);
    if (n !== null) {
      const field = this.numberFields.find((f) => !filled.has(f.id));
      if (!field) return { type: 'unrecognized', text, reason: 'a number, but no number question is open' };
      return this.answer(field, run, true);
    }
    const hits: Array<{ f: RuleField; index: number; score: number }> = [];
    for (const f of this.fields) {
      if (f.kind !== 'pick') continue;
      const m = matchPick(text, f.choices.map((c) => spokenOf(c.label)), BARE_MIN);
      if (m.kind === 'hit') hits.push({ f, index: m.index, score: m.score });
    }
    if (hits.length === 0) return { type: 'unrecognized', text, reason: 'no field or command' };
    const top = Math.max(...hits.map((h) => h.score));
    const best = hits.filter((h) => top - h.score < 0.05);
    if (best.length > 1) return { type: 'unrecognized', text, reason: 'which field' };
    const h = best[0]!;
    return { type: 'answer', fieldId: h.f.id, value: h.f.choices[h.index]!.value, choiceIndex: h.index, assumed: true };
  }

  private answer(f: RuleField, valueTokens: string[], assumed: boolean): Command {
    const heard = valueTokens.join(' ');
    if (valueTokens.length === 0) return { type: 'unrecognized', text: f.spoken, reason: `no value for ${f.spoken}` };
    switch (f.kind) {
      case 'number':
      case 'integer': {
        const n = parseNumber(valueTokens);
        if (n === null) return { type: 'unrecognized', text: `${f.spoken} ${heard}`, reason: 'not a number' };
        if (f.kind === 'integer' && n !== Math.floor(n)) return { type: 'unrecognized', text: heard, reason: 'needs a whole number' };
        if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
          return { type: 'unrecognized', text: heard, reason: 'out of range' };
        }
        return { type: 'answer', fieldId: f.id, value: n, assumed };
      }
      case 'yesno':
        if (YES.has(heard)) return { type: 'answer', fieldId: f.id, value: true, assumed };
        if (NO.has(heard)) return { type: 'answer', fieldId: f.id, value: false, assumed };
        return { type: 'unrecognized', text: heard, reason: 'not a plain yes or no' };
      case 'pick': {
        const m = matchPick(heard, f.choices.map((c) => spokenOf(c.label)));
        if (m.kind === 'hit') return { type: 'answer', fieldId: f.id, value: f.choices[m.index]!.value, choiceIndex: m.index, assumed };
        if (m.kind === 'ambiguous') return { type: 'unrecognized', text: heard, reason: 'ambiguous' };
        return { type: 'unrecognized', text: heard, reason: 'not on the list' };
      }
      case 'text':
        return { type: 'answer', fieldId: f.id, value: heard, assumed };
    }
  }
}

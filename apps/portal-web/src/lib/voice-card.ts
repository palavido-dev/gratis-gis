// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FormSchema, Question } from '@gratis-gis/form-schema';
import { spokenOf, VoiceRules, type Command, type RuleField } from './voice-rules';

/**
 * The printable card for hands-free voice collection: what a person on a clipboard can say, in the order of
 * the form, taken from the same rules the Android and iPhone apps use (clients/android/.../voice/VoiceVocabulary.kt
 * and VoiceParser.kt, and their line for line twins on iOS). Everything on the card is something the phones
 * really take, so the card never promises a phrase that is refused.
 *
 * Every phrase the card prints is checked with a copy of the phones' parser (voice-rules.ts): a phrase that
 * does not come out as the one answer it shows is left off the card and the question or entry is listed as
 * "on the screen". So a choice like "Point Reyes" or "Done Ridge" (a command word inside it), two fields the
 * phones confuse (Cover and Clover), and so on, never reach the paper.
 *
 * Rules carried over from the phones:
 * - Only text, number, whole number, yes/no and pick-one questions are filled by voice. Questions that are
 *   hidden, read-only or calculated are not. A repeating group is not. A plain group's children are.
 * - Two questions that are spoken the same way are both left to the screen.
 * - A bare number goes to the first empty number question, so the card always says the field name first.
 * - A bare yes or no is not understood, only a named one ("flowering yes").
 * - A pick-list entry spoken as a command word ("done", "note") cannot be said, so it is not offered.
 * - The built-in NOTE command stores nothing today. A text question named Note (or Notes) takes "note ..."
 *   as its own name, so that is what the card shows, and only when the form has one.
 * - No negative numbers.
 * Voice works in English only.
 */

export type VoiceCardKind = 'pick' | 'number' | 'integer' | 'yesno' | 'text';

export interface VoiceCardField {
  id: string;
  /** The question's label as the form shows it. */
  label: string;
  /** What is said to name it: the label, lowercased, punctuation gone. */
  spoken: string;
  /** The words to say when they differ from the label by more than case and simple punctuation, else empty. */
  sayAs: string;
  kind: VoiceCardKind;
  /** Pick entries that can be said, in list order (at most {@link MAX_CHOICES}). */
  choices: string[];
  /** Entries of [choices] that hold a digit: a recognizer may hear the number as a word, which is refused. */
  numberChoices: string[];
  /** Entries left off the card because the list is long. */
  moreChoices: number;
  /** Entries that cannot be said: a command word, "point" or a field name inside them, or too close to another. */
  unsayable: string[];
  /** "0 to 100", "whole number", or empty. */
  range: string;
  /** A phrase that works, without quotes, for the example line. */
  example: string;
  /** The question only shows (or can only be filled) for some answers on the form. */
  sometimes: boolean;
  /** The form will not save without an answer. */
  required: boolean;
}

export interface VoiceCard {
  title: string;
  fields: VoiceCardField[];
  /** Labels of questions that stay on the screen (photos, dates, names that clash, ...), in form order. */
  byTouch: string[];
}

export const MAX_CHOICES = 24;

/** Question types that show text or structure only, so there is nothing to answer. */
const DISPLAY_ONLY = new Set(['note', 'divider', 'image-display', 'page', 'hidden', 'calculated']);

/** A location question: the hands-free point itself supplies the position. */
const LOCATION = new Set(['geopoint']);

export { spokenOf };

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function wholeWords(n: number): string {
  if (n < 20) return ONES[n]!;
  if (n < 100) return TENS[Math.floor(n / 10)]! + (n % 10 ? ` ${ONES[n % 10]}` : '');
  return `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${wholeWords(n % 100)}` : ''}`;
}

/** A number as it is said: "forty", "two point five". From 1000 on it stays digits (the phones have no "thousand"). */
export function numberWords(n: number): string {
  if (n >= 1000) return String(n);
  const whole = Math.floor(n);
  const tenth = Math.round((n - whole) * 10);
  return tenth === 0 ? wholeWords(whole) : `${wholeWords(whole)} point ${ONES[tenth]}`;
}

function inRange(n: number, min: number | undefined, max: number | undefined): boolean {
  return (min === undefined || n >= min) && (max === undefined || n <= max);
}

/** A value inside the question's range that the phones will parse, preferring a natural one. */
export function exampleNumber(kind: 'number' | 'integer', min?: number, max?: number): number | null {
  const wholes = [40, 3, 12, 7, 1, 0, 100, 25];
  const tenths = [2.5, 0.5, 12.5, 7.5];
  const candidates = kind === 'number' ? [...tenths, ...wholes] : wholes;
  const hit = candidates.find((n) => inRange(n, min, max));
  if (hit !== undefined) return hit;
  // A range that none of those fit: the nearest whole number inside it.
  const from = Math.max(0, Math.ceil(min ?? 0));
  return inRange(from, min, max) && from <= 99999 ? from : null;
}

function rangeText(kind: 'number' | 'integer', min?: number, max?: number): string {
  const base = kind === 'integer' ? 'whole number' : '';
  const span =
    min !== undefined && max !== undefined
      ? `${min} to ${max}`
      : min !== undefined
        ? `${min} or more`
        : max !== undefined
          ? `up to ${max}`
          : '';
  const digits = (max ?? min ?? 0) >= 1000 ? 'say the digits' : '';
  return [base, span, digits].filter(Boolean).join(', ');
}

type Q = Question & { calculate?: unknown; visibleIf?: unknown; readOnly?: unknown; visible?: unknown; required?: unknown };

interface Found {
  q: Q;
  kind: VoiceCardKind;
  /** Hidden or read-only for good: the phones count its name but never fill it. */
  closed: boolean;
  /** Shown, or fillable, only for some answers. */
  sometimes: boolean;
}

/**
 * Every question the phones would put in their vocabulary (read-only and hidden ones too, because the phones
 * count those when they look for two questions with one name), and the visible ones they leave to the screen.
 */
function collect(
  questions: readonly Question[],
  out: Found[],
  touch: Array<{ label: string }>,
  inheritedSometimes: boolean,
  inheritedClosed: boolean,
) {
  for (const raw of questions) {
    const q = raw as Q;
    const closedHere = inheritedClosed || q.visible === false;
    if (q.type === 'group') {
      const g = q as unknown as { repeat?: unknown; children: Question[] };
      if (g.repeat) {
        if (q.label.trim() && !closedHere) touch.push({ label: q.label });
      } else {
        collect(g.children, out, touch, inheritedSometimes || q.visibleIf != null, closedHere);
      }
      continue;
    }
    if (DISPLAY_ONLY.has(q.type) || LOCATION.has(q.type)) continue;
    if (q.calculate != null) continue;
    const kind = kindOf(q);
    const readOnlyFor = q.readOnly === true;
    const sometimes = inheritedSometimes || q.visibleIf != null || (q.readOnly != null && typeof q.readOnly !== 'boolean');
    if (kind) {
      out.push({ q, kind, closed: closedHere || readOnlyFor, sometimes });
    } else if (q.label.trim() && !closedHere && !readOnlyFor) {
      touch.push({ label: q.label });
    }
  }
}

function kindOf(q: Q): VoiceCardKind | null {
  switch (q.type) {
    case 'text':
    case 'regex':
    case 'multiline':
      return 'text';
    case 'number':
      return 'number';
    case 'integer':
      return 'integer';
    case 'boolean':
      return 'yesno';
    case 'select-one': {
      const choices = (q as { choices?: unknown[] }).choices;
      return Array.isArray(choices) && choices.length > 0 ? 'pick' : null;
    }
    default:
      return null;
  }
}

function ruleField(f: Found): RuleField {
  const q = f.q as Q & { min?: number; max?: number; choices?: Array<{ label: string; value: string }> };
  return {
    id: q.id,
    label: q.label,
    spoken: spokenOf(q.label),
    kind: f.kind,
    choices: (q.choices ?? []).map((c) => ({ label: c.label, value: c.value })),
    min: q.min,
    max: q.max,
  };
}

/** The label's words, lowercased with bare punctuation dropped: what the label already says. */
function labelWords(label: string): string {
  return label
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean)
    .join(' ');
}

/** Build the card for one layer's form. Pick lists must already be resolved into the questions' choices. */
export function buildVoiceCard(form: Pick<FormSchema, 'title' | 'questions'>): VoiceCard {
  const found: Found[] = [];
  const touch: Array<{ label: string }> = [];
  collect(form.questions, found, touch, false, false);

  const usable = found.filter((f) => spokenOf(f.q.label) !== '');
  const rules = new VoiceRules(usable.map(ruleField));
  const inVocab = new Set(rules.fields.map((f) => f.id));

  // Names the phones cannot tell apart (a plural, or one letter off on a long word) go to the first field in
  // form order that matches, so the later one cannot be reached. Both are left to the screen.
  const clash = new Set<string>();
  for (const f of rules.fields) {
    const hit = rules.fieldAt(f.spoken.split(' '), 0, true);
    if (hit && hit[0].id !== f.id) {
      clash.add(f.id);
      clash.add(hit[0].id);
    }
  }

  const fields: VoiceCardField[] = [];
  const byTouch = touch.map((t) => t.label);
  for (const f of usable) {
    if (f.closed) continue;
    if (!inVocab.has(f.q.id) || clash.has(f.q.id)) {
      byTouch.push(f.q.label);
      continue;
    }
    const card = fieldOf(f, rules);
    if (card) fields.push(card);
    else byTouch.push(f.q.label);
  }
  for (const f of found) if (!f.closed && spokenOf(f.q.label) === '' && f.q.label.trim()) byTouch.push(f.q.label);

  const order = new Map<string, number>();
  flatten(form.questions).forEach((label, i) => {
    if (!order.has(label)) order.set(label, i);
  });
  byTouch.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  return { title: form.title, fields, byTouch: [...new Set(byTouch)] };
}

function flatten(qs: readonly Question[]): string[] {
  return qs.flatMap((q) => [q.label, ...(q.type === 'group' ? flatten((q as { children: Question[] }).children) : [])]);
}

/** True when [phrase], said to the phones, is exactly one answer to field [id] (and to choice [choice], if given). */
function saysOnly(rules: VoiceRules, phrase: string, id: string, check: (c: Extract<Command, { type: 'answer' }>) => boolean): boolean {
  const cmds = rules.parse(phrase);
  const only = cmds.length === 1 ? cmds[0]! : null;
  return !!only && only.type === 'answer' && only.fieldId === id && check(only);
}

function fieldOf(f: Found, rules: VoiceRules): VoiceCardField | null {
  const q = f.q as Q & { min?: number; max?: number; choices?: Array<{ label: string }> };
  const spoken = spokenOf(q.label);
  const base: VoiceCardField = {
    id: q.id,
    label: q.label,
    spoken,
    sayAs: labelWords(q.label) === spoken ? '' : spoken,
    kind: f.kind,
    choices: [],
    numberChoices: [],
    moreChoices: 0,
    unsayable: [],
    range: '',
    example: '',
    sometimes: f.sometimes,
    required: q.required === true,
  };
  switch (f.kind) {
    case 'pick': {
      const say: string[] = [];
      const cannot: string[] = [];
      (q.choices ?? []).forEach((c, idx) => {
        const s = spokenOf(c.label);
        if (!s) return;
        const ok = saysOnly(rules, `${spoken} ${s}`, q.id, (a) => a.choiceIndex === idx);
        (ok ? say : cannot).push(c.label);
      });
      if (say.length === 0) return null;
      const shown = say.slice(0, MAX_CHOICES);
      return {
        ...base,
        choices: shown,
        numberChoices: shown.filter((c) => /\d/.test(c)),
        moreChoices: say.length - shown.length,
        unsayable: cannot,
        example: `${spoken} ${spokenOf(shown[0]!)}`,
      };
    }
    case 'number':
    case 'integer': {
      const n = exampleNumber(f.kind, q.min, q.max);
      if (n === null) return null;
      const example = `${spoken} ${numberWords(n)}`;
      if (!saysOnly(rules, example, q.id, (a) => a.value === n)) return null;
      return { ...base, range: rangeText(f.kind, q.min, q.max), example };
    }
    case 'yesno':
      if (!saysOnly(rules, `${spoken} yes`, q.id, (a) => a.value === true)) return null;
      if (!saysOnly(rules, `${spoken} no`, q.id, (a) => a.value === false)) return null;
      return { ...base, example: `${spoken} yes` };
    case 'text':
      if (!saysOnly(rules, `${spoken} steep slope`, q.id, (a) => a.value === 'steep slope')) return null;
      return { ...base, example: spoken };
  }
}

/** Every phrase the card prints for a person to say, with the answer it must give. The tests run these through the rules. */
export function cardPhrases(card: VoiceCard): Array<{ phrase: string; fieldId: string; choice?: string; value?: unknown }> {
  const out: Array<{ phrase: string; fieldId: string; choice?: string; value?: unknown }> = [];
  for (const f of card.fields) {
    if (f.kind === 'pick') for (const c of f.choices) out.push({ phrase: `${f.spoken} ${spokenOf(c)}`, fieldId: f.id, choice: c });
    else if (f.kind === 'yesno') {
      out.push({ phrase: `${f.spoken} yes`, fieldId: f.id, value: true });
      out.push({ phrase: `${f.spoken} no`, fieldId: f.id, value: false });
    } else if (f.kind === 'text') out.push({ phrase: `${f.spoken} steep slope`, fieldId: f.id, value: 'steep slope' });
    else out.push({ phrase: f.example, fieldId: f.id });
  }
  return out;
}

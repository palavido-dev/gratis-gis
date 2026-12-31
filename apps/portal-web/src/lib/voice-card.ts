// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FormSchema, Question } from '@gratis-gis/form-schema';

/**
 * The printable card for hands-free voice collection: what a person on a clipboard can say, in the order of
 * the form, taken from the same rules the Android and iPhone apps use (clients/android/.../voice/VoiceVocabulary.kt
 * and VoiceParser.kt, and their line for line twins on iOS). Everything on the card is something the phones
 * really take, so the card never promises a phrase that is refused.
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
  kind: VoiceCardKind;
  /** Pick entries that can be said, in list order (at most {@link MAX_CHOICES}). */
  choices: string[];
  /** Entries left off the card because the list is long. */
  moreChoices: number;
  /** Entries that cannot be said because they sound like a command. */
  unsayable: string[];
  /** "0 to 100", "whole number", or empty. */
  range: string;
  /** A phrase that works, without quotes, for the example line. */
  example: string;
  /** The question only shows for some answers on the form. */
  sometimes: boolean;
}

export interface VoiceCard {
  title: string;
  fields: VoiceCardField[];
  /** Labels of questions that stay on the screen (photos, dates, ...), in form order. */
  byTouch: string[];
}

export const MAX_CHOICES = 24;

/** Words that are commands to the phones. A pick entry spelled like one cannot be said. */
const COMMAND_WORDS = new Set([
  'point', 'undo', 'scratch', 'repeat', 'reread', 'done', 'save', 'submit', 'pause', 'resume', 'note', 'notes',
]);

/** Question types that show text or structure only, so there is nothing to answer. */
const DISPLAY_ONLY = new Set(['note', 'divider', 'image-display', 'page', 'hidden', 'calculated']);

/** A location question: the hands-free point itself supplies the position. */
const LOCATION = new Set(['geopoint']);

/** The same normal form the phones use: lowercase letters and digits with single spaces. */
export function spokenOf(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function wholeWords(n: number): string {
  if (n < 20) return ONES[n]!;
  if (n < 100) return TENS[Math.floor(n / 10)]! + (n % 10 ? ` ${ONES[n % 10]}` : '');
  return `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${wholeWords(n % 100)}` : ''}`;
}

/** A number as it is said: "forty", "two point five". Over 999 it stays digits, which the phones also take. */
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
  return [base, span].filter(Boolean).join(', ');
}

type Q = Question & { calculate?: unknown; visibleIf?: unknown; readOnly?: unknown; visible?: unknown };

interface Found {
  q: Q;
  kind: VoiceCardKind;
  /** The question only shows for some answers on the form. */
  sometimes: boolean;
}

/** What the phones' vocabulary would offer, and what stays on the screen, in form order. */
function collect(questions: readonly Question[], out: Found[], touch: Array<{ label: string; q: Q }>, inherited: boolean) {
  for (const raw of questions) {
    const q = raw as Q;
    if (q.type === 'group') {
      const g = q as unknown as { repeat?: unknown; children: Question[] };
      if (g.repeat) {
        if (q.label.trim()) touch.push({ label: q.label, q });
      } else {
        collect(g.children, out, touch, inherited || q.visibleIf != null);
      }
      continue;
    }
    if (DISPLAY_ONLY.has(q.type) || LOCATION.has(q.type)) continue;
    // Hidden, read-only and calculated questions are never filled, by voice or by hand.
    if (q.visible === false || q.readOnly === true || q.calculate != null) continue;
    const sometimes = inherited || q.visibleIf != null;
    const kind = kindOf(q);
    if (kind) {
      out.push({ q, kind, sometimes });
    } else if (q.label.trim()) {
      touch.push({ label: q.label, q });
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

/** Build the card for one layer's form. Pick lists must already be resolved into the questions' choices. */
export function buildVoiceCard(form: Pick<FormSchema, 'title' | 'questions'>): VoiceCard {
  const found: Found[] = [];
  const touch: Array<{ label: string; q: Q }> = [];
  collect(form.questions, found, touch, false);

  // Two questions spoken the same way cannot be told apart, so neither is filled by voice.
  const counts = new Map<string, number>();
  for (const f of found) {
    const s = spokenOf(f.q.label);
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const fields: VoiceCardField[] = [];
  const byTouch = touch.map((t) => t.label);
  for (const f of found) {
    const spoken = spokenOf(f.q.label);
    if (!spoken) continue;
    if ((counts.get(spoken) ?? 0) > 1) {
      byTouch.push(f.q.label);
      continue;
    }
    fields.push(fieldOf(f, spoken));
  }
  // Keep the touch list in the order of the form, not discovery order of the two passes.
  const order = new Map<string, number>();
  flatten(form.questions).forEach((label, i) => order.set(label, i));
  byTouch.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  return { title: form.title, fields, byTouch: [...new Set(byTouch)] };
}

function flatten(qs: readonly Question[]): string[] {
  return qs.flatMap((q) => [q.label, ...(q.type === 'group' ? flatten((q as { children: Question[] }).children) : [])]);
}

function fieldOf(f: Found, spoken: string): VoiceCardField {
  const q = f.q as Q & { min?: number; max?: number; choices?: Array<{ label: string }> };
  const base = {
    id: q.id,
    label: q.label,
    spoken,
    kind: f.kind,
    choices: [] as string[],
    moreChoices: 0,
    unsayable: [] as string[],
    range: '',
    example: '',
    sometimes: f.sometimes,
  };
  switch (f.kind) {
    case 'pick': {
      const say: string[] = [];
      const cannot: string[] = [];
      for (const c of q.choices ?? []) {
        const s = spokenOf(c.label);
        if (!s) continue;
        if (COMMAND_WORDS.has(s)) cannot.push(c.label);
        else say.push(c.label);
      }
      const shown = say.slice(0, MAX_CHOICES);
      return {
        ...base,
        choices: shown,
        moreChoices: say.length - shown.length,
        unsayable: cannot,
        example: shown.length ? `${spoken} ${spokenOf(shown[0]!)}` : spoken,
      };
    }
    case 'number':
    case 'integer': {
      const n = exampleNumber(f.kind, q.min, q.max);
      return {
        ...base,
        range: rangeText(f.kind, q.min, q.max),
        example: n === null ? `${spoken} (a number)` : `${spoken} ${numberWords(n)}`,
      };
    }
    case 'yesno':
      return { ...base, example: `${spoken} yes` };
    case 'text':
      return { ...base, example: spoken };
  }
}

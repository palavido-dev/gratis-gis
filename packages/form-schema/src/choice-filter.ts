// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Narrowing a choice list from an earlier answer (cascading choices).
 *
 * A select-one, select-many or ranking question may carry a `choiceFilter`:
 * rules, ANDed, each keeping the choices whose `column` equals the answer to
 * an earlier question at the same level. Columns are the choices' `values`
 * (inline) or a pick list's extra columns (resolved into `values` before the
 * engine runs).
 *
 * Rules for clearing (design: plan/survey-logic-import-design-2026-12-30.md, M5):
 *  - Only a change the person makes clears an answer. `clearNarrowedAnswers`
 *    takes the response before and after that change; nothing here clears
 *    on load.
 *  - A select-many keeps the values that are still allowed.
 *  - A stored answer outside the narrowed set on an existing record or a
 *    resumed draft is reported by `outsideNarrowed`, not removed.
 */

import type { Choice, FormSchema, Question, Response } from './index';

export interface ChoiceFilterRule {
  /** Key of the choice column to compare (a choice's `values` key). */
  column: string;
  /** Id of an earlier question at the same level whose answer is compared. */
  source: string;
  /** Also keep choices whose column is empty (XLSForm `col=${q} or col=''`). */
  orEmpty?: boolean | undefined;
}

export interface ChoiceFilter {
  rules: ChoiceFilterRule[];
}

type Choosing = Question & { choices?: Choice[]; choiceFilter?: ChoiceFilter };

export function isFilterable(q: Question): boolean {
  return q.type === 'select-one' || q.type === 'select-many' || q.type === 'ranking';
}

function filterOf(q: Question): ChoiceFilter | undefined {
  if (!isFilterable(q)) return undefined;
  const f = (q as Choosing).choiceFilter;
  return f && Array.isArray(f.rules) && f.rules.length > 0 ? f : undefined;
}

/** The answers a source holds, as comparable strings. Empty means unanswered. */
function answersOf(value: unknown): string[] {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) {
    return value.filter((v) => v !== null && v !== undefined && v !== '').map((v) => String(v));
  }
  if (typeof value === 'object') return [];
  return [String(value)];
}

function columnValue(c: Choice, column: string): string {
  const v = c.values && Object.prototype.hasOwnProperty.call(c.values, column) ? c.values[column] : undefined;
  return typeof v === 'string' ? v : '';
}

/**
 * Indexes (into `q.choices`) of the choices allowed now, or undefined when the
 * question has no filter. `level` is the response at the question's own level
 * (the form, or one repeat instance).
 */
export function allowedChoiceIndexes(q: Question, level: Response): number[] | undefined {
  const filter = filterOf(q);
  if (!filter) return undefined;
  const choices = (q as Choosing).choices ?? [];
  const wanted = filter.rules.map((r) => new Set(answersOf(level[r.source])));
  const out: number[] = [];
  choices.forEach((c, i) => {
    const ok = filter.rules.every((r, k) => {
      const have = columnValue(c, r.column);
      if (have === '') return r.orEmpty === true || false;
      return wanted[k]!.has(have);
    });
    if (ok) out.push(i);
  });
  return out;
}

/** True when a rule's source has no answer yet (the list is waiting on it). */
export function choiceFilterWaiting(q: Question, level: Response): boolean {
  const filter = filterOf(q);
  if (!filter) return false;
  return filter.rules.some((r) => answersOf(level[r.source]).length === 0);
}

/** Answer values of `q` that are not in its narrowed set. Empty when unfiltered or fine. */
export function valuesOutsideNarrowed(q: Question, level: Response): string[] {
  const allowed = allowedChoiceIndexes(q, level);
  if (!allowed) return [];
  const choices = (q as Choosing).choices ?? [];
  const ok = new Set(allowed.map((i) => choices[i]!.value));
  const mine = answersOf(level[q.id]);
  // Only values that the full list knows about count; a value the list never
  // had is the existing membership check's business.
  const known = new Set(choices.map((c) => c.value));
  return mine.filter((v) => known.has(v) && !ok.has(v));
}

export interface OutsideNarrowed {
  /** `<group>[<i>].<id>` for repeat instances, else the id. */
  path: string;
  id: string;
  values: string[];
}

/** Every filtered answer in the response that is outside its narrowed set. */
export function outsideNarrowed(form: FormSchema, response: Response): OutsideNarrowed[] {
  const out: OutsideNarrowed[] = [];
  const walk = (qs: Question[], level: Response, prefix: string): void => {
    for (const q of qs) {
      if (q.type === 'group') {
        if (q.repeat) {
          const inst = level[q.id];
          if (!Array.isArray(inst)) continue;
          inst.forEach((row, i) => {
            if (row && typeof row === 'object' && !Array.isArray(row)) {
              walk(q.children, row as Response, `${prefix}${q.id}[${i}].`);
            }
          });
        } else {
          walk(q.children, level, prefix);
        }
        continue;
      }
      const values = valuesOutsideNarrowed(q, level);
      if (values.length > 0) out.push({ path: `${prefix}${q.id}`, id: q.id, values });
    }
  };
  walk(form.questions, response, '');
  return out;
}

/** Message shown on a question whose answer is no longer in its list. */
export const NO_LONGER_IN_LIST = 'No longer in this list. Pick again.';

/** Errors for answers outside their narrowed set. Clients add these to validate(); the server records them instead of refusing. */
export function validateNarrowed(form: FormSchema, response: Response): Array<{ questionId: string; message: string }> {
  return outsideNarrowed(form, response).map((o) => ({ questionId: o.path, message: NO_LONGER_IN_LIST }));
}

export interface ClearedNote {
  path: string;
  id: string;
  /** Values removed from the answer. */
  removed: string[];
}

/**
 * The response after a change the person made, with answers that the change
 * took out of their narrowed list removed. Only questions whose source answer
 * changed between `before` and `after` are touched, in form order, so a chain
 * settles in one pass (a filter may only name an earlier question; see
 * `choiceFilterProblems`). A select-many keeps the values still allowed.
 */
export function clearNarrowedAnswers(
  form: FormSchema,
  before: Response,
  after: Response,
): { response: Response; notes: ClearedNote[] } {
  const notes: ClearedNote[] = [];
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

  const level = (qs: Question[], was: Response, now: Response, prefix: string, outer: ReadonlySet<string> = new Set()): Response => {
    let cur = now;
    // A plain group answers at the same level, so what changed above it counts inside it.
    const changed = new Set<string>(outer);
    // Plain groups answer at this level, so a change in one counts for every question after it.
    const flat = (list: Question[]): Question[] => list.flatMap((q) => (q.type === 'group' && !q.repeat ? flat(q.children) : [q]));
    for (const q of flat(qs)) if (!same(was[q.id], now[q.id])) changed.add(q.id);
    for (const q of qs) {
      if (q.type === 'group') {
        if (q.repeat) {
          const rows = cur[q.id];
          const oldRows = was[q.id];
          if (!Array.isArray(rows) || !Array.isArray(oldRows)) continue;
          const next = rows.map((row, i) => {
            const prev = oldRows[i];
            if (!row || typeof row !== 'object' || Array.isArray(row) || !prev || typeof prev !== 'object') return row;
            return level(q.children, prev as Response, row as Response, `${prefix}${q.id}[${i}].`);
          });
          if (next.some((r, i) => r !== rows[i])) cur = { ...cur, [q.id]: next };
        } else {
          const out = level(q.children, was, cur, prefix, changed);
          if (out !== cur) {
            for (const c of q.children) if (!same(cur[c.id], out[c.id])) changed.add(c.id);
            cur = out;
          }
        }
        continue;
      }
      const filter = filterOf(q);
      if (!filter || !filter.rules.some((r) => changed.has(r.source))) continue;
      const outside = valuesOutsideNarrowed(q, cur);
      if (outside.length === 0) continue;
      const v = cur[q.id];
      let next: unknown;
      if (Array.isArray(v)) next = v.filter((x) => !outside.includes(String(x)));
      else next = null;
      const clean: Response = { ...cur };
      if (next === null || (Array.isArray(next) && next.length === 0)) delete clean[q.id];
      else clean[q.id] = next;
      cur = clean;
      changed.add(q.id);
      notes.push({ path: `${prefix}${q.id}`, id: q.id, removed: outside });
    }
    return cur;
  };

  return { response: level(form.questions, before, after, ''), notes };
}

export interface ChoiceFilterProblem {
  questionId: string;
  message: string;
}

/**
 * Problems with the filters on a form: a source that is missing, later in the
 * form, at another level, or not an answerable question; an unknown column; a
 * filter that names its own question. A later source also rules out cycles.
 */
export function choiceFilterProblems(form: FormSchema): ChoiceFilterProblem[] {
  const out: ChoiceFilterProblem[] = [];
  const sourceTypes = new Set(['select-one', 'select-many', 'text', 'number', 'integer', 'boolean']);
  const check = (qs: Question[]): void => {
    const earlier = new Map<string, Question>();
    const visit = (list: Question[]): void => {
      for (const q of list) {
        if (q.type === 'group' && !q.repeat) {
          // Same level: children answer at this level (#288).
          visit(q.children);
          continue;
        }
        if (q.type === 'group' && q.repeat) {
          check(q.children);
          earlier.set(q.id, q);
          continue;
        }
        const f = filterOf(q);
        if (f) {
          const choices = (q as Choosing).choices ?? [];
          const named = (q as { pickListId?: string }).pickListId;
          for (const r of f.rules) {
            const src = earlier.get(r.source);
            if (r.source === q.id) out.push({ questionId: q.id, message: 'A list cannot be narrowed by its own answer.' });
            else if (!src) out.push({ questionId: q.id, message: `"${r.source}" is not an earlier question at the same level.` });
            else if (!sourceTypes.has(src.type)) out.push({ questionId: q.id, message: `"${r.source}" cannot be used to narrow a list.` });
            if (!r.column) out.push({ questionId: q.id, message: 'Pick the column to match.' });
            else if (!named && choices.length > 0 && !choices.some((c) => c.values && Object.prototype.hasOwnProperty.call(c.values, r.column))) {
              out.push({ questionId: q.id, message: `No choice has a "${r.column}" column.` });
            }
          }
        }
        earlier.set(q.id, q);
      }
    };
    visit(qs);
  };
  check(form.questions);
  return out;
}

/** Whether any question in the form carries a filter. */
export function formUsesChoiceFilter(form: FormSchema): boolean {
  const walk = (qs: unknown): boolean => {
    if (!Array.isArray(qs)) return false;
    return (qs as Question[]).some((q) => (q && filterOf(q) !== undefined) || walk((q as { children?: unknown })?.children));
  };
  return walk(form?.questions);
}

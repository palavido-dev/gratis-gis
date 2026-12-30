// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Survey logic an XLSForm import could not carry over.
 *
 * The importer keeps the original text of each such piece on the question
 * (`meta.xlsform.<column>`) with the reason and what the form does instead
 * (`meta.xlsformNotes.<column>`). These helpers read that back for the
 * designer's review panel and for the warning before a form is shared.
 *
 * A piece counts as unresolved until the author either writes the rule
 * themselves (the matching field on the question is then set) or marks it
 * handled, which moves it to `meta.xlsformHandled`.
 */

import type { FormSchema, Question } from './index';

export type LogicColumn = 'relevant' | 'constraint' | 'calculation' | 'required' | 'read_only' | 'choice_filter' | 'repeat_count' | 'trigger';

export interface UnresolvedLogic {
  questionId: string;
  label: string;
  column: LogicColumn;
  original: string;
  reason?: string;
  effect?: string;
}

const COLUMNS: readonly LogicColumn[] = ['relevant', 'constraint', 'calculation', 'required', 'read_only', 'choice_filter', 'repeat_count', 'trigger'];

/** The question field that holds the rule once the author writes it. */
const RESOLVED_BY: Record<LogicColumn, string | null> = {
  relevant: 'visibleIf',
  constraint: 'constraint',
  calculation: 'calculate',
  required: 'required',
  read_only: 'readOnly',
  choice_filter: 'choiceFilter',
  repeat_count: null,
  trigger: null,
};

type Meta = {
  xlsform?: Record<string, string>;
  xlsformNotes?: Record<string, { reason?: string; effect?: string }>;
  xlsformHandled?: Record<string, string>;
};

function isPlaceholderCalculation(v: unknown): boolean {
  const e = v as { op?: string; operands?: unknown[] } | null | undefined;
  if (!e || e.op !== 'concat' || !Array.isArray(e.operands) || e.operands.length !== 1) return false;
  const o = e.operands[0] as { value?: unknown };
  return o?.value === '';
}

function isRuleSet(q: Question, column: LogicColumn): boolean {
  const field = RESOLVED_BY[column];
  if (!field) return false;
  const v = (q as unknown as Record<string, unknown>)[field];
  // The importer gives a calculated question an empty placeholder because the
  // type needs one; it is not a rule the author wrote.
  if (column === 'calculation' && isPlaceholderCalculation(v)) return false;
  // Turning required back on is how the author answers "required was turned off".
  if (column === 'required') return v === true || (v !== undefined && v !== null && typeof v === 'object');
  // `readOnly` also holds plain true or false; only a written rule resolves the note.
  return v !== undefined && v !== null && typeof v === 'object';
}

function walk(qs: Question[], visit: (q: Question) => void): void {
  for (const q of qs) {
    visit(q);
    const kids = (q as { children?: unknown }).children;
    if (Array.isArray(kids)) walk(kids as Question[], visit);
  }
}

/** Every piece of imported logic that still does nothing, in form order. */
export function unresolvedLogic(form: FormSchema): UnresolvedLogic[] {
  const out: UnresolvedLogic[] = [];
  walk(form?.questions ?? [], (q) => {
    const meta = (q.meta ?? {}) as Meta;
    const raw = meta.xlsform;
    if (!raw) return;
    for (const column of COLUMNS) {
      const original = raw[column];
      if (typeof original !== 'string' || original === '') continue;
      if (isRuleSet(q, column)) continue;
      const note = meta.xlsformNotes?.[column];
      out.push({
        questionId: q.id,
        label: (q as { label?: string }).label ?? q.id,
        column,
        original,
        ...(note?.reason ? { reason: note.reason } : {}),
        ...(note?.effect ? { effect: note.effect } : {}),
      });
    }
  });
  return out;
}

/** The form with one piece marked handled: it stays on the question as a record but no longer counts. */
export function markLogicHandled(form: FormSchema, questionId: string, column: LogicColumn): FormSchema {
  const apply = (qs: Question[]): Question[] =>
    qs.map((q) => {
      let next = q;
      if (q.id === questionId) {
        const meta = (q.meta ?? {}) as Meta;
        const original = meta.xlsform?.[column];
        if (typeof original === 'string') {
          const { [column]: _gone, ...rest } = meta.xlsform!;
          const notes = { ...(meta.xlsformNotes ?? {}) };
          delete notes[column];
          next = {
            ...q,
            meta: {
              ...(q.meta ?? {}),
              xlsform: rest,
              xlsformNotes: notes,
              xlsformHandled: { ...(meta.xlsformHandled ?? {}), [column]: original },
            },
          } as Question;
        }
      }
      const kids = (next as { children?: unknown }).children;
      if (Array.isArray(kids)) next = { ...next, children: apply(kids as Question[]) } as Question;
      return next;
    });
  return { ...form, questions: apply(form.questions) };
}

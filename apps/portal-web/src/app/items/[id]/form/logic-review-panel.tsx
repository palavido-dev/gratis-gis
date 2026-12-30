// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { markLogicHandled, unresolvedLogic, type FormSchema, type QuestionId } from '@gratis-gis/form-schema';
import { useT } from '@/lib/i18n/locale-context';

/**
 * Imported survey logic that did not carry over, with what the form does
 * instead. Shown above the design canvas for as long as any piece is
 * unresolved. A piece stops counting when the author writes the rule on the
 * question or marks it handled here (its text is kept on the question).
 */
export function LogicReviewPanel({
  form,
  onChange,
  onSelect,
}: {
  form: FormSchema;
  onChange: (next: FormSchema) => void;
  onSelect: (id: QuestionId) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const items = unresolvedLogic(form);
  if (items.length === 0) return null;
  return (
    <section
      role="status"
      aria-label={t('formDesigner.logicReview.title', { count: items.length })}
      className="shrink-0 border-b border-warn/40 bg-warn/10 px-4 py-2 text-xs"
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0 text-warn" aria-hidden />
        <p className="min-w-0 flex-1 font-medium text-ink-1">{t('formDesigner.logicReview.title', { count: items.length })}</p>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="rounded border border-border bg-surface-1 px-2 py-1 text-ink-1 hover:bg-surface-2"
        >
          {open ? t('formDesigner.logicReview.hide') : t('formDesigner.logicReview.show')}
        </button>
      </div>
      {open ? (
        <div className="mt-2 space-y-2">
          <p className="text-muted">{t('formDesigner.logicReview.intro')}</p>
          <ul className="space-y-2">
            {items.map((it) => (
              <li key={`${it.questionId}:${it.column}`} className="rounded border border-warn/30 bg-surface-1 p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink-1">{it.label}</span>
                  <span className="text-2xs uppercase tracking-wide text-warn">{t(`formDesigner.logicReview.col_${it.column}`)}</span>
                </div>
                <p className="mt-1 text-2xs text-muted">{t('formDesigner.logicReview.original')}</p>
                <code className="block break-words rounded bg-surface-2 px-2 py-1 text-2xs text-ink-1">{it.original}</code>
                {it.reason ? <p className="mt-1 text-ink-1">{it.reason}</p> : null}
                {it.effect ? (
                  <p className="mt-1 text-ink-1">
                    <span className="font-medium">{t('formDesigner.logicReview.effect')}: </span>
                    {it.effect}
                  </p>
                ) : null}
                <div className="mt-2 flex gap-2">
                  <button
                    type="button"
                    onClick={() => onSelect(it.questionId)}
                    className="rounded border border-border bg-surface-1 px-2 py-1 text-ink-1 hover:bg-surface-2"
                  >
                    {t('formDesigner.logicReview.select')}
                  </button>
                  <button
                    type="button"
                    onClick={() => onChange(markLogicHandled(form, it.questionId, it.column))}
                    className="rounded border border-border bg-surface-1 px-2 py-1 text-ink-1 hover:bg-surface-2"
                  >
                    {t('formDesigner.logicReview.handled')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

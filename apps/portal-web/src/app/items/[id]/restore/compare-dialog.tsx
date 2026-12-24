// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';

import {
  KIND_LABEL,
  moveSummary,
  showPlace,
  showValue,
  shortId,
  type CompareVersion,
  type CompareView,
} from '@/lib/restore-flow';
import type { MeasureSystem } from '@gratis-gis/shared-types';
import { KindGlyph } from './kind-glyph';

/**
 * One record side by side: how it was before the period's first edit, how
 * the period left it, and how it is now. Only fields that changed show. A
 * value that changed again after the period is marked, because a restore
 * will not overwrite it.
 */
export function CompareDialog(props: {
  url: string;
  recordId: string;
  recordName: string | null;
  locale: string;
  system: MeasureSystem;
  onClose: () => void;
}) {
  const { url, recordId, recordName, locale, system, onClose } = props;
  const [view, setView] = useState<CompareView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let live = true;
    fetch(url, { headers: { accept: 'application/json' } })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as
          (CompareView & { message?: string }) | null;
        if (!res.ok || !body)
          throw new Error(body?.message ?? `Something went wrong (${res.status}).`);
        if (live) setView(body);
      })
      .catch((e: unknown) => live && setErr(e instanceof Error ? e.message : 'Could not load it.'));
    return () => {
      live = false;
    };
  }, [url]);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const when = (v: CompareVersion | null) =>
    v
      ? `${v.by?.name ?? 'Someone'}, ${new Date(v.at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}`
      : 'no earlier version kept';

  const head = 'px-3 py-2 text-left align-top text-xs font-medium text-ink-0';
  const cell = 'px-3 py-2 align-top text-sm';

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-auto bg-black/40 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Compare ${recordName ?? `record ${shortId(recordId)}`}`}
        className="mt-10 w-full max-w-4xl rounded-md border border-border bg-surface-0 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-base font-semibold">
              {recordName ?? `Record ${shortId(recordId)}`}
            </h2>
            <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted">
              {view ? <KindGlyph kind={view.kind} /> : null}
              {view ? KIND_LABEL[view.kind] : ''}
              <span className="font-mono">{shortId(recordId)}</span>
            </p>
          </div>
          <button
            ref={closeRef}
            type="button"
            aria-label="Close"
            className="rounded p-1 text-muted hover:bg-surface-2"
            onClick={onClose}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {err ? (
          <p role="alert" className="px-4 py-6 text-sm text-danger">
            {err}
          </p>
        ) : !view ? (
          <p className="flex items-center gap-2 px-4 py-6 text-sm text-muted">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading
          </p>
        ) : (
          <div className="overflow-auto px-1 py-2">
            <table className="w-full min-w-[40rem] border-collapse">
              <thead>
                <tr className="border-b border-border">
                  <th className={head}>Field</th>
                  <th className={head}>
                    Before the period
                    <span className="block font-normal text-muted">{when(view.before)}</span>
                  </th>
                  <th className={head}>
                    Where the period left it
                    <span className="block font-normal text-muted">{when(view.mistaken)}</span>
                  </th>
                  <th className={head}>
                    Now
                    <span className="block font-normal text-muted">{when(view.now)}</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {view.geometry.changedInPeriod || view.geometry.changedSince ? (
                  <tr>
                    <th scope="row" className={`${cell} text-left font-medium`}>
                      Place
                    </th>
                    <td className={cell}>{showPlace(view.geometry.before)}</td>
                    <td className={`${cell} ${view.geometry.changedInPeriod ? 'bg-warn/10' : ''}`}>
                      {showPlace(view.geometry.mistaken)}
                      {view.geometry.changedInPeriod &&
                      moveSummary(view.geometry.before, view.geometry.mistaken, system) ? (
                        <span className="mt-0.5 block text-xs text-ink-0" data-testid="moved-by">
                          Moved {moveSummary(view.geometry.before, view.geometry.mistaken, system)}{' '}
                          from where it was
                        </span>
                      ) : null}
                    </td>
                    <td className={`${cell} ${view.geometry.changedSince ? 'bg-accent/10' : ''}`}>
                      {showPlace(view.geometry.now)}
                      {view.geometry.changedSince ? (
                        <span className="mt-0.5 block text-2xs text-muted">
                          Changed again since
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ) : null}
                {view.fields.map((f) => (
                  <tr key={f.name}>
                    <th scope="row" className={`${cell} text-left font-medium`}>
                      {f.name}
                    </th>
                    <td className={cell}>{showValue(f.before)}</td>
                    <td className={`${cell} ${f.changedInPeriod ? 'bg-warn/10' : ''}`}>
                      {showValue(f.mistaken)}
                    </td>
                    <td className={`${cell} ${f.changedSince ? 'bg-accent/10' : ''}`}>
                      {showValue(f.now)}
                      {f.changedSince ? (
                        <span className="mt-0.5 block text-2xs text-muted">
                          Changed again since
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
                {view.fields.length === 0 &&
                !view.geometry.changedInPeriod &&
                !view.geometry.changedSince ? (
                  <tr>
                    <td colSpan={4} className="px-3 py-6 text-center text-sm text-muted">
                      No field values differ.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
            <p className="px-3 pb-2 pt-3 text-xs text-muted">
              Shaded: changed in the period. A restore puts the first column back where the second
              still holds the mistaken value, and leaves anything changed again since.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

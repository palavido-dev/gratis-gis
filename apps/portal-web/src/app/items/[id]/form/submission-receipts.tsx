// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { FileDown } from 'lucide-react';
import { useFormat } from '@/lib/i18n/format';
import { receiptsPanelState } from './submission-receipts-state';
import { useT } from '@/lib/i18n/locale-context';

interface SubmissionRow {
  id: string;
  capturedAt: string;
  response?: unknown;
}

interface KeptAnswers {
  entries: Array<[string, string]>;
  /** Files among the answers of removed questions: the owner opens them here. */
  files: Array<{ key: string; name: string }>;
  cut: boolean;
}

/** Uploaded file descriptors anywhere inside a kept value. */
function keptFiles(value: unknown, out: Array<{ key: string; name: string }>): void {
  if (Array.isArray(value)) {
    for (const v of value) keptFiles(v, out);
  } else if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.key === 'string' && typeof o.name === 'string' && typeof o.url === 'string') {
      out.push({ key: o.key, name: o.name });
    } else {
      for (const v of Object.values(o)) keptFiles(v, out);
    }
  }
}

/** Answers the server kept from questions no longer on the form (the
 *  reserved key written when the response was stored), as plain text. */
function keptAnswers(response: unknown): KeptAnswers | null {
  if (!response || typeof response !== 'object') return null;
  const kept = (response as Record<string, unknown>).__retained;
  if (!kept || typeof kept !== 'object') return null;
  const k = kept as { removed?: unknown; unrecognized?: unknown; cut?: unknown };
  const entries: Array<[string, string]> = [];
  const files: Array<{ key: string; name: string }> = [];
  keptFiles(k.removed, files);
  for (const group of [k.removed, k.unrecognized]) {
    if (!group || typeof group !== 'object') continue;
    for (const [key, value] of Object.entries(group)) {
      entries.push([key, typeof value === 'string' ? value : JSON.stringify(value)]);
    }
  }
  return entries.length === 0 ? null : { entries, files, cut: k.cut === true };
}

/**
 * Recent submissions with a text-PDF receipt. Hidden when the
 * caller cannot list submissions (anyone who is not the owner
 * or an org admin). The Responses page remains the full browser.
 */
export function SubmissionReceipts({ formId }: { formId: string }) {
  const t = useT();
  const fmt = useFormat();
  const [rows, setRows] = useState<SubmissionRow[] | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/forms/${formId}/submissions?limit=20`);
        if (cancelled) return;
        // 404 is the answer for a form outside the viewer's org, so it
        // hides the panel the same as a missing permission.
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          setHidden(true);
          return;
        }
        if (!res.ok) {
          setRows([]);
          setLoadFailed(true);
          return;
        }
        setLoadFailed(false);
        const body = (await res.json()) as SubmissionRow[];
        setRows(Array.isArray(body) ? body : []);
      } catch {
        if (!cancelled) {
          setRows([]);
          setLoadFailed(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [formId, reloadKey]);

  if (hidden || rows === null) return null;

  async function download(id: string) {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/portal/forms/${formId}/submissions/${id}/pdf`);
      if (!res.ok) {
        // The server refuses a receipt it cannot draw faithfully, and
        // names the characters.
        const body = res.status === 422 ? await res.json().catch(() => null) : null;
        const chars: unknown = body?.characters;
        setError(
          body?.code === 'receipt_text_unsupported' && Array.isArray(chars)
            ? t('submissionReceipts.unsupportedText', { chars: chars.join(' ') })
            : t('submissionReceipts.downloadFailed'),
        );
        return;
      }
      const blob = await res.blob();
      const header = res.headers.get('content-disposition');
      const quoted = /filename="([^"]+)"/i.exec(header ?? '');
      const filename = quoted?.[1] || `submission-${id.slice(0, 8)}.pdf`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      setError(t('submissionReceipts.downloadFailed'));
    } finally {
      setBusyId(null);
    }
  }

  const state = receiptsPanelState({ loadFailed, rowCount: rows.length });

  return (
    <div className="mb-4 rounded-md border border-border bg-surface-1 px-3 py-3">
      <h2 className="text-sm font-medium text-ink-0">
        {t('submissionReceipts.title')}
      </h2>
      <p className="mt-1 text-2xs text-muted">
        {t('submissionReceipts.intro')}
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-ink-0">
          {error}
        </p>
      ) : null}
      {loadFailed ? (
        <div className="mt-2 flex items-center gap-2">
          <p role="alert" className="text-xs text-ink-0">
            {t('submissionReceipts.loadFailed')}
          </p>
          <button
            type="button"
            onClick={() => {
              setRows(null);
              setLoadFailed(false);
              setReloadKey((n) => n + 1);
            }}
            className="inline-flex h-7 items-center rounded-md border border-border bg-surface-0 px-2 text-xs text-ink-0 hover:bg-surface-2"
          >
            {t('submissionReceipts.retry')}
          </button>
        </div>
      ) : state === 'empty' ? (
        <p className="mt-2 text-xs text-muted">
          {t('submissionReceipts.empty')}
        </p>
      ) : (
        <ul className="mt-2 space-y-1">
          {rows.map((row) => (
            <li key={row.id}>
             <div className="flex items-center justify-between gap-3">
              <span className="text-xs text-ink-1">
                {fmt.dateTime(row.capturedAt) || row.capturedAt}
              </span>
              <button
                type="button"
                onClick={() => void download(row.id)}
                disabled={busyId === row.id}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-surface-0 px-2 text-xs text-ink-0 hover:bg-surface-2 disabled:opacity-50"
              >
                <FileDown className="h-3.5 w-3.5" />
                {busyId === row.id
                  ? t('submissionReceipts.preparing')
                  : t('submissionReceipts.downloadPdf')}
              </button>
             </div>
             {(() => {
               const kept = keptAnswers(row.response);
               if (!kept) return null;
               return (
                 <details className="mt-1 text-2xs text-muted">
                   <summary className="cursor-pointer">
                     {t('submissionReceipts.keptAnswers', { count: kept.entries.length })}
                     {kept.cut ? ` ${t('submissionReceipts.keptCut')}` : ''}
                   </summary>
                   <dl className="mt-1 space-y-0.5">
                     {kept.entries.map(([key, value]) => (
                       <div key={key} className="flex gap-2">
                         <dt className="font-medium text-ink-1">{key}</dt>
                         <dd className="break-all">{value}</dd>
                       </div>
                     ))}
                   </dl>
                   {kept.files.length > 0 ? (
                     <ul className="mt-1 space-y-0.5">
                       {kept.files.map((f) => (
                         <li key={f.key}>
                           <a
                             className="text-accent underline"
                             href={`/api/portal/forms/${formId}/submissions/${row.id}/kept-file?key=${encodeURIComponent(f.key)}`}
                             target="_blank"
                             rel="noopener noreferrer"
                           >
                             {f.name}
                           </a>
                         </li>
                       ))}
                     </ul>
                   ) : null}
                 </details>
               );
             })()}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

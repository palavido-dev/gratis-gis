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
        setError(t('submissionReceipts.downloadFailed'));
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
            <li key={row.id} className="flex items-center justify-between gap-3">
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
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

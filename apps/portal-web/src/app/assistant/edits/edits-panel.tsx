// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

import { useT } from '@/lib/i18n/locale-context';

export interface EditBatch {
  batchId: string;
  kind: string;
  status: string;
  planHash: string;
  counts: Record<string, unknown>;
  summary: Record<string, unknown> & { confirmRequired?: boolean };
  rowsTotal: number;
  rowsDone: number;
  itemId: string;
  layerKey: string;
  createdAt: string;
  expiresAt: string;
  undoNote?: string;
  error?: string;
}

const STATUS: Record<string, { statusKey: string }> = {
  planned: { statusKey: 'assistantEdits.status_planned' },
  awaiting_review: { statusKey: 'assistantEdits.status_awaiting_review' },
  queued: { statusKey: 'assistantEdits.status_queued' },
  running: { statusKey: 'assistantEdits.status_running' },
  applied: { statusKey: 'assistantEdits.status_applied' },
  partial: { statusKey: 'assistantEdits.status_partial' },
  cancelled: { statusKey: 'assistantEdits.status_cancelled' },
  failed: { statusKey: 'assistantEdits.status_failed' },
  undone: { statusKey: 'assistantEdits.status_undone' },
};

const KIND: Record<string, { kindKey: string }> = {
  add_field: { kindKey: 'assistantEdits.kind_add_field' },
  calculate_field: { kindKey: 'assistantEdits.kind_calculate_field' },
  map_values: { kindKey: 'assistantEdits.kind_map_values' },
  update_where: { kindKey: 'assistantEdits.kind_update_where' },
  update_rows: { kindKey: 'assistantEdits.kind_update_rows' },
  add_rows: { kindKey: 'assistantEdits.kind_add_rows' },
  delete_rows: { kindKey: 'assistantEdits.kind_delete_rows' },
};

const BASE = '/api/portal/assistant-edit/batches';
const ACTIVE = new Set(['queued', 'running']);

function useBatches(path: string) {
  const [data, setData] = useState<EditBatch | EditBatch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch(path, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      setData((await res.json()) as EditBatch | EditBatch[]);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'error');
    }
  }, [path]);
  useEffect(() => {
    void load();
  }, [load]);
  const polling = (Array.isArray(data) ? data : data ? [data] : []).some((b) => ACTIVE.has(b.status));
  useEffect(() => {
    if (!polling) return;
    const id = setInterval(() => void load(), 3000);
    return () => clearInterval(id);
  }, [polling, load]);
  return { data, error, reload: load };
}

export function EditsList() {
  const t = useT();
  const { data, error } = useBatches(BASE);
  if (error) return <p className="text-sm text-danger">{t('assistantEdits.loadError')}</p>;
  if (!Array.isArray(data)) return null;
  if (data.length === 0) return <p className="text-sm text-muted">{t('assistantEdits.empty')}</p>;
  return (
    <ul className="divide-y divide-line rounded-lg border border-line">
      {data.map((b) => (
        <li key={b.batchId} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
          <div>
            <p className="font-medium text-ink-0">{t(KIND[b.kind]?.kindKey ?? 'assistantEdits.title')}</p>
            <p className="text-muted">
              {t(STATUS[b.status]?.statusKey ?? 'assistantEdits.title')} · {b.rowsTotal.toLocaleString()} {t('assistantEdits.rows').toLowerCase()}
            </p>
          </div>
          <Link href={`/assistant/edits/${b.batchId}`} className="font-medium text-accent hover:underline">
            {t('assistantEdits.open')}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function EditDetail({ id }: { id: string }) {
  const t = useT();
  const { data, error, reload } = useBatches(`${BASE}/${id}`);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const act = async (action: 'approve' | 'cancel' | 'undo', planHash?: string) => {
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(`${BASE}/${id}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(planHash ? { planHash } : {}),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        setProblem(body.message ?? String(res.status));
      }
    } finally {
      setBusy(false);
      await reload();
    }
  };

  if (error) return <p className="text-sm text-danger">{t('assistantEdits.loadError')}</p>;
  if (!data || Array.isArray(data)) return null;
  const b = data;
  const waiting = b.status === 'planned' || b.status === 'awaiting_review';
  const canUndo = b.status === 'applied' || b.status === 'partial';
  const skipped =
    Number((b.counts as { apply?: { skippedEdited?: number } }).apply?.skippedEdited ?? 0) > 0;
  const btn = 'rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50';
  return (
    <div className="space-y-5">
      <div>
        <p className="text-lg font-semibold text-ink-0">{t(KIND[b.kind]?.kindKey ?? 'assistantEdits.title')}</p>
        <p className="text-sm text-muted">{t(STATUS[b.status]?.statusKey ?? 'assistantEdits.title')}</p>
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt className="text-muted">{t('assistantEdits.layer')}</dt>
          <dd>
            <Link href={`/items/${b.itemId}`} className="text-accent hover:underline">
              {b.layerKey}
            </Link>
          </dd>
        </div>
        <div>
          <dt className="text-muted">{t('assistantEdits.rows')}</dt>
          <dd>
            {ACTIVE.has(b.status) || b.rowsDone > 0
              ? t('assistantEdits.progress', { done: b.rowsDone.toLocaleString(), total: b.rowsTotal.toLocaleString() })
              : b.rowsTotal.toLocaleString()}
          </dd>
        </div>
      </dl>
      <section>
        <h2 className="mb-1 text-sm font-semibold text-ink-0">{t('assistantEdits.plan')}</h2>
        <pre className="max-h-64 overflow-auto rounded-md border border-line bg-surface-1 p-3 text-xs">
          {JSON.stringify({ counts: b.counts, summary: b.summary }, null, 2)}
        </pre>
      </section>
      {waiting && b.summary.confirmRequired ? (
        <p className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-sm">{t('assistantEdits.confirmNeeded')}</p>
      ) : null}
      {b.undoNote && canUndo ? <p className="text-sm text-muted">{b.undoNote}</p> : null}
      {skipped ? <p className="text-sm text-muted">{t('assistantEdits.undoSkipped')}</p> : null}
      {b.error ? <p className="text-sm text-danger">{t('assistantEdits.error', { message: b.error })}</p> : null}
      {problem ? <p className="text-sm text-danger">{t('assistantEdits.error', { message: problem })}</p> : null}
      <div className="flex gap-2">
        {waiting ? (
          <>
            <button type="button" disabled={busy} onClick={() => void act('approve', b.planHash)} className={`${btn} bg-accent text-white`}>
              {t('assistantEdits.approve')}
            </button>
            <button type="button" disabled={busy} onClick={() => void act('cancel')} className={`${btn} border border-line`}>
              {t('assistantEdits.cancel')}
            </button>
          </>
        ) : null}
        {ACTIVE.has(b.status) ? (
          <button type="button" disabled={busy} onClick={() => void act('cancel')} className={`${btn} border border-line`}>
            {t('assistantEdits.stop')}
          </button>
        ) : null}
        {canUndo ? (
          <button type="button" disabled={busy} onClick={() => void act('undo')} className={`${btn} border border-line`}>
            {t('assistantEdits.undo')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

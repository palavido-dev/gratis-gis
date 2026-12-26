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
  undoRecreates?: boolean;
  operation?: Record<string, unknown>;
  appliedAt?: string;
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
  expired: { statusKey: 'assistantEdits.status_expired' },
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
    <ul className="divide-y divide-border rounded-lg border border-border">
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

type T = ReturnType<typeof useT>;

const show = (v: unknown): string => (typeof v === 'string' ? JSON.stringify(v) : v === null ? 'blank' : String(v));

/** What the batch will write, in plain words, from the frozen operation the approval is bound to. */
function WillDo({ b, t }: { b: EditBatch; t: T }) {
  const op = (b.operation ?? {}) as Record<string, unknown>;
  const lines: string[] = [];
  let table: string[] = [];
  const ids = Array.isArray(op.ids) ? (op.ids as unknown[]).length : 0;
  switch (b.kind) {
    case 'add_field': {
      const f = (op.field ?? {}) as { name?: string; type?: string };
      lines.push(t('assistantEdits.op_newField', { name: f.name ?? '', type: f.type ?? '' }));
      break;
    }
    case 'calculate_field':
      lines.push(t('assistantEdits.op_field', { field: String(op.field ?? '') }));
      lines.push(t('assistantEdits.op_expression', { expression: String(op.expression ?? '') }));
      lines.push(t('assistantEdits.op_type', { type: String(op.outputType ?? '') }));
      break;
    case 'map_values': {
      const mapping = (op.mapping ?? {}) as Record<string, unknown>;
      lines.push(t('assistantEdits.op_mapping', { field: String(op.sourceField ?? op.field ?? ''), count: Object.keys(mapping).length }));
      table = Object.entries(mapping).slice(0, 50).map(([from, to]) => t('assistantEdits.op_mappingRow', { from: show(from), to: show(to) }));
      if (op.sourceField && op.sourceField !== op.field) lines.push(t('assistantEdits.op_field', { field: String(op.field ?? '') }));
      break;
    }
    case 'update_where':
      lines.push(t('assistantEdits.op_field', { field: String(op.field ?? '') }));
      lines.push(t('assistantEdits.op_where', { where: String(op.where ?? '') }));
      lines.push(t('assistantEdits.op_setValue', { value: show(op.value) }));
      break;
    case 'update_rows': {
      lines.push(t('assistantEdits.op_ids', { count: ids }));
      lines.push(t('assistantEdits.op_set'));
      table = Object.entries((op.set ?? {}) as Record<string, unknown>).map(([k, v]) => t('assistantEdits.op_setRow', { field: k, value: show(v) }));
      if (op.allowClearing === true) lines.push(t('assistantEdits.op_clearing'));
      break;
    }
    case 'add_rows':
      lines.push(t('assistantEdits.op_addRows', { count: Array.isArray(op.features) ? (op.features as unknown[]).length : 0 }));
      break;
    case 'delete_rows':
      lines.push(t('assistantEdits.op_deleteRows', { count: ids }));
      break;
  }
  return (
    <section>
      <h2 className="mb-1 text-sm font-semibold text-ink-0">{t('assistantEdits.willDo')}</h2>
      <ul className="space-y-1 text-sm">
        {lines.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      {table.length > 0 ? (
        <ul className="mt-1 max-h-48 overflow-auto rounded-md border border-border bg-surface-1 p-2 font-mono text-xs">
          {table.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const COUNT_KEYS = [
  'requested',
  'matched',
  'willChange',
  'unchanged',
  'willOverwrite',
  'willFill',
  'willClear',
  'willAdd',
  'willDelete',
  'willAddField',
  'notFound',
  'errors',
] as const;

/** The plan's numbers and examples in plain words, in place of the stored JSON. */
function PlanNumbers({ b, t }: { b: EditBatch; t: T }) {
  const counts = b.counts as Record<string, unknown>;
  const rows = COUNT_KEYS.filter((k) => typeof counts[k] === 'number' && (counts[k] as number) > 0);
  const summary = b.summary as {
    sample?: Array<{ id: string; before?: unknown; after?: unknown; properties?: Record<string, unknown> }>;
    topErrors?: Array<{ reason: string; n: number }>;
  };
  const sample = (summary.sample ?? []).slice(0, 10);
  const errors = summary.topErrors ?? [];
  return (
    <section>
      <h2 className="mb-1 text-sm font-semibold text-ink-0">{t('assistantEdits.details')}</h2>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
        {rows.map((k) => (
          <div key={k} className="contents">
            <dt className="text-muted">{t(`assistantEdits.count_${k}`)}</dt>
            <dd>{(counts[k] as number).toLocaleString()}</dd>
          </div>
        ))}
      </dl>
      {sample.length > 0 ? (
        <>
          <h3 className="mb-1 mt-3 text-sm font-medium text-ink-0">{t('assistantEdits.sampleTitle')}</h3>
          <ul className="max-h-48 overflow-auto rounded-md border border-border bg-surface-1 p-2 font-mono text-xs">
            {sample.map((r) => (
              <li key={r.id}>
                {r.properties
                  ? t('assistantEdits.sampleRowProps', {
                      id: r.id,
                      values: Object.entries(r.properties)
                        .map(([k, v]) => `${k} = ${show(v)}`)
                        .join(', '),
                    })
                  : t('assistantEdits.sampleRow', { id: r.id, before: show(r.before), after: show(r.after) })}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {errors.length > 0 ? (
        <>
          <h3 className="mb-1 mt-3 text-sm font-medium text-ink-0">{t('assistantEdits.errorsTitle')}</h3>
          <ul className="space-y-1 text-sm">
            {errors.map((e) => (
              <li key={e.reason}>{t('assistantEdits.errorRow', { reason: e.reason, count: e.n })}</li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

/** The layer's name, found from its item; the key until the name is known. */
function useLayerName(itemId: string, layerKey: string): string {
  const [name, setName] = useState(layerKey);
  useEffect(() => {
    if (itemId === '') return;
    let live = true;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/items/${itemId}`, { cache: 'no-store' });
        if (!res.ok) return;
        const item = (await res.json()) as { data?: { layers?: Array<{ id: string; name?: string }> } };
        const hit = item.data?.layers?.find((l) => l.id === layerKey);
        if (live && hit?.name) setName(hit.name);
      } catch {
        // The key stays.
      }
    })();
    return () => {
      live = false;
    };
  }, [itemId, layerKey]);
  return name;
}

export function EditDetail({ id }: { id: string }) {
  const t = useT();
  const { data, error, reload } = useBatches(`${BASE}/${id}`);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const layerName = useLayerName(data && !Array.isArray(data) ? data.itemId : '', data && !Array.isArray(data) ? data.layerKey : '');

  const act = async (action: 'approve' | 'cancel' | 'undo', planHash?: string) => {
    setBusy(true);
    setProblem(null);
    try {
      const res = await fetch(`${BASE}/${id}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(planHash ? { planHash, ...(confirmed ? { confirmed: true } : {}) } : {}),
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
  const canUndo = b.status === 'applied' || b.status === 'partial' || (b.status === 'cancelled' && Boolean(b.appliedAt));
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
              {layerName}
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
      <WillDo b={b} t={t} />
      <PlanNumbers b={b} t={t} />
      {waiting && b.summary.confirmRequired ? (
        <div className="space-y-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm">
          <p>{t('assistantEdits.confirmNeeded')}</p>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              checked={confirmed}
              disabled={busy}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>{t('assistantEdits.confirmCheck')}</span>
          </label>
        </div>
      ) : null}
      {b.undoRecreates && (waiting || canUndo) ? <p className="text-sm text-muted">{t('assistantEdits.undoRecreates')}</p> : null}
      {skipped ? <p className="text-sm text-muted">{t('assistantEdits.undoSkipped')}</p> : null}
      {b.error ? <p className="text-sm text-danger">{t('assistantEdits.error', { message: b.error })}</p> : null}
      {problem ? <p className="text-sm text-danger">{t('assistantEdits.error', { message: problem })}</p> : null}
      <div className="flex gap-2">
        {waiting ? (
          <>
            <button
              type="button"
              disabled={busy || (Boolean(b.summary.confirmRequired) && !confirmed)}
              onClick={() => void act('approve', b.planHash)} className={`${btn} bg-accent text-accent-foreground`}
            >
              {t('assistantEdits.approve')}
            </button>
            <button type="button" disabled={busy} onClick={() => void act('cancel')} className={`${btn} border border-border`}>
              {t('assistantEdits.cancel')}
            </button>
          </>
        ) : null}
        {ACTIVE.has(b.status) ? (
          <button type="button" disabled={busy} onClick={() => void act('cancel')} className={`${btn} border border-border`}>
            {t('assistantEdits.stop')}
          </button>
        ) : null}
        {canUndo ? (
          <button type="button" disabled={busy} onClick={() => void act('undo')} className={`${btn} border border-border`}>
            {t('assistantEdits.undo')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

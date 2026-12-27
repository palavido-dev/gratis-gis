// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { AlertTriangle, CheckCircle2, Loader2, LogIn } from 'lucide-react';
import { apiErrorMessage } from '@/lib/api-error';
import type { StoredExportAgoMessage } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';
import { exportMessageText, jobErrorText, messageOf, messagesOf } from './export-message';

const BASE = '/api/portal/admin/export-ago';
const CATEGORIES = ['feature_layers', 'files', 'web_maps', 'groups', 'sharing'] as const;
type Category = (typeof CATEGORIES)[number];

interface Connection {
  id: string;
  orgHost: string;
  displayName: string;
}

interface PlanEntry {
  itemId: string;
  title: string;
  status: string;
  notes: StoredExportAgoMessage[];
  layers?: Array<{ layerId: string; name: string; features: number; attachments: number }>;
  fileName?: string;
}

interface Plan {
  selection: { categories: Category[]; excludeItemIds: string[]; onChanged: 'skip' | 'replace' };
  layers: PlanEntry[];
  files: PlanEntry[];
  /** Absent on a plan made before web maps and groups could be sent. */
  webMaps?: Array<{ itemId: string; title: string; layers: number; status: string; notes: StoredExportAgoMessage[] }>;
  groups?: Array<{ groupId: string; title: string; status: string; notes: StoredExportAgoMessage[] }>;
  sharing?: { org: number; groupShares: number; notes: StoredExportAgoMessage[] } | null;
  notSent: Array<{ type: string; count: number; reason: StoredExportAgoMessage }>;
  warnings: StoredExportAgoMessage[];
  blockers: StoredExportAgoMessage[];
}

interface RunResult {
  sent: Array<{ title: string; features?: number; attachments?: number }>;
  skipped: Array<{ title: string; reason: StoredExportAgoMessage }>;
  failed: Array<{ title: string; error: string }>;
  notes: StoredExportAgoMessage[];
}

interface Job {
  id: string;
  status: string;
  portalUrl: string;
  targetUsername: string;
  plan: Plan | null;
  report: RunResult | null;
  total: number;
  done: number;
  currentItem: string | null;
  errorMessage: string | null;
  tokenExpiresAt: string | null;
}

/** An item type as people know it ("Tile layer"), or the stored name when it has no label. */
function notSentTypeLabel(t: (key: string) => string, type: string): string {
  const key = `newItemType.${type}.label`;
  const label = t(key);
  return label === key ? type : label;
}

const BUSY = ['planning', 'queued', 'running'];

export function ToAgoView() {
  const t = useT();
  const jobId = useSearchParams().get('job');
  const [conns, setConns] = useState<Connection[]>([]);
  const [connId, setConnId] = useState('');
  const [cats, setCats] = useState<Category[]>([...CATEGORIES]);
  const [agree, setAgree] = useState(false);
  const [replace, setReplace] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const call = useCallback(async (path: string, init?: RequestInit): Promise<Response> => {
    const resp = await fetch(`${BASE}${path}`, init);
    if (!resp.ok) throw new Error(await apiErrorMessage(resp));
    return resp;
  }, []);

  useEffect(() => {
    if (jobId) return;
    void (async () => {
      try {
        const resp = await fetch('/api/portal/admin/import-ago/connections');
        if (!resp.ok) throw new Error(await apiErrorMessage(resp));
        const list = (await resp.json()) as Connection[];
        setConns(list);
        if (list[0]) setConnId(list[0].id);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, [jobId]);

  const refresh = useCallback(async () => {
    if (!jobId) return;
    try {
      setJob((await (await call(`/jobs/${encodeURIComponent(jobId)}`)).json()) as Job);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [jobId, call]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The box starts from the plan's own mode, so a reload shows what Send will do.
  const planMode = job?.plan?.selection.onChanged;
  useEffect(() => {
    if (planMode) setReplace(planMode === 'replace');
  }, [planMode, job?.plan]);

  useEffect(() => {
    if (!job || !BUSY.includes(job.status)) return;
    const id = window.setInterval(() => void refresh(), 1500);
    return () => window.clearInterval(id);
  }, [job, refresh]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const signIn = () =>
    act(async () => {
      const resp = await call('/oauth/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          connectionId: connId,
          redirectUri: `${window.location.origin}/admin/migrations/to-ago/callback`,
          categories: cats,
          acknowledge: agree,
        }),
      });
      const { authorizeUrl } = (await resp.json()) as { authorizeUrl: string };
      window.location.assign(authorizeUrl);
    });

  const post = (path: string, body?: unknown) =>
    act(async () => {
      const resp = await call(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      setJob((await resp.json()) as Job);
    });

  const statusLabel = (s: string) => t(`adminExportAgo.status.${s}`);

  if (!jobId) {
    const ready = connId !== '' && cats.length > 0 && agree;
    return (
      <div className="space-y-4">
        {error && <p className="text-sm text-danger">{error}</p>}
        <section className="rounded-lg border border-border bg-surface-1 p-4">
          <label className="block text-xs font-medium text-muted" htmlFor="ago-conn">
            {t('adminExportAgo.connection')}
          </label>
          {conns.length === 0 ? (
            <p className="mt-1 text-sm text-muted">{t('adminExportAgo.noConnections')}</p>
          ) : (
            <select
              id="ago-conn"
              value={connId}
              onChange={(e) => setConnId(e.target.value)}
              className="mt-1 w-full rounded-md border border-border bg-surface-0 px-2 py-1.5 text-sm"
            >
              {conns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.displayName} ({c.orgHost})
                </option>
              ))}
            </select>
          )}
          <fieldset className="mt-4">
            <legend className="text-xs font-medium text-muted">{t('adminExportAgo.whatToSend')}</legend>
            {CATEGORIES.map((c) => (
              <label key={c} className="mt-1 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={cats.includes(c)}
                  onChange={(e) => setCats(e.target.checked ? [...cats, c] : cats.filter((x) => x !== c))}
                />
                {t(`adminExportAgo.cat.${c}`)}
              </label>
            ))}
          </fieldset>
        </section>
        <section className="rounded-lg border border-warn/40 bg-surface-1 p-4">
          <h2 className="text-sm font-semibold">{t('adminExportAgo.consentHeading')}</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted">
            {['consent1', 'consent2', 'consent3', 'consent4', 'consent5'].map((k) => (
              <li key={k}>{t(`adminExportAgo.${k}`)}</li>
            ))}
          </ul>
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
            {t('adminExportAgo.consentCheck')}
          </label>
          <button
            type="button"
            disabled={!ready || busy}
            onClick={() => void signIn()}
            className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground disabled:opacity-50"
          >
            <LogIn className="h-4 w-4" />
            {t('adminExportAgo.signIn')}
          </button>
        </section>
      </div>
    );
  }

  if (!job) {
    return error ? <p className="text-sm text-danger">{error}</p> : <Loader2 className="h-5 w-5 animate-spin" />;
  }

  const plan = job.plan;
  const busyNow = BUSY.includes(job.status);
  return (
    <div className="space-y-4">
      {error && <p className="text-sm text-danger">{error}</p>}
      <p className="text-sm">
        {t('adminExportAgo.signedInAs', { host: new URL(job.portalUrl).host, user: job.targetUsername })}
        <span className="ml-2 rounded bg-surface-2 px-1.5 py-0.5 text-2xs uppercase tracking-wide text-muted">
          {t(`adminExportAgo.jobStatus.${job.status}`)}
        </span>
      </p>
      {job.errorMessage && (
        <p className="flex items-start gap-1.5 text-sm text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {jobErrorText(t, job.errorMessage)}
        </p>
      )}
      {busyNow && (
        <p className="flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('adminExportAgo.progress', { done: job.done, total: job.total })}
          {job.currentItem ? ` · ${job.currentItem}` : ''}
        </p>
      )}

      {plan && (
        <section className="rounded-lg border border-border bg-surface-1 p-4">
          <h2 className="text-sm font-semibold">{t('adminExportAgo.planHeading')}</h2>
          {messagesOf(plan, 'blockers').map((b, i) => (
            <p key={i} className="mt-2 text-sm text-danger">{exportMessageText(t, b)}</p>
          ))}
          {messagesOf(plan, 'warnings').map((w, i) => (
            <p key={i} className="mt-2 text-sm text-warn">{exportMessageText(t, w)}</p>
          ))}
          <table className="mt-3 w-full text-left text-sm">
            <tbody>
              {([
                ...plan.layers,
                ...plan.files,
                ...(plan.webMaps ?? []).map((m) => ({ itemId: m.itemId, title: m.title, status: m.status, notes: m.notes, fileName: t('adminExportAgo.webMapLayers', { count: m.layers }) })),
                ...(plan.groups ?? []).map((g) => ({ itemId: g.groupId, title: g.title, status: g.status, notes: g.notes })),
              ] as PlanEntry[]).map((e) => (
                <tr key={e.itemId} className="border-t border-border align-top">
                  <td className="py-1.5 pr-3 font-medium">{e.title}</td>
                  <td className="py-1.5 pr-3 text-muted">
                    {e.layers
                      ? e.layers.map((l) => t('adminExportAgo.layerCounts', { name: l.name, features: l.features, attachments: l.attachments })).join('; ')
                      : e.fileName}
                  </td>
                  <td className="py-1.5">
                    {statusLabel(e.status)}
                    {messagesOf(e, 'notes').map((n, i) => (
                      <p key={i} className="text-xs text-muted">{exportMessageText(t, n)}</p>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {plan.sharing && (
            <div className="mt-3 text-sm">
              <p>{t('adminExportAgo.sharingSummary', { org: plan.sharing.org, groups: plan.sharing.groupShares })}</p>
              {messagesOf(plan.sharing, 'notes').map((n, i) => (
                <p key={i} className="text-xs text-muted">{exportMessageText(t, n)}</p>
              ))}
            </div>
          )}
          {plan.notSent.length > 0 && (
            <div className="mt-3">
              <h3 className="text-xs font-medium text-muted">{t('adminExportAgo.notSentHeading')}</h3>
              <ul className="mt-1 text-sm text-muted">
                {plan.notSent.map((n) => (
                  <li key={n.type}>{notSentTypeLabel(t, n.type)} × {n.count}: {exportMessageText(t, messageOf(n, 'reason'))}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {job.status === 'signed_in' || job.status === 'planned' ? (
        <section className="flex flex-wrap items-center gap-3">
          {job.status === 'planned' && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
              {t('adminExportAgo.replaceOption')}
            </label>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void post(`/jobs/${job.id}/plan`, { onChanged: replace ? 'replace' : 'skip' })}
            className="rounded-md border border-border bg-surface-0 px-3 py-1.5 text-sm font-medium hover:bg-surface-2 disabled:opacity-50"
          >
            {t('adminExportAgo.runDryRun')}
          </button>
          {job.status === 'planned' && plan && plan.blockers.length === 0 && (replace ? 'replace' : 'skip') !== plan.selection.onChanged && (
            <span className="text-sm text-muted">{t('adminExportAgo.rerunForChoice')}</span>
          )}
          {job.status === 'planned' && plan && plan.blockers.length === 0 && (replace ? 'replace' : 'skip') === plan.selection.onChanged && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void post(`/jobs/${job.id}/run`, plan.selection)}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground disabled:opacity-50"
            >
              {t('adminExportAgo.send')}
            </button>
          )}
        </section>
      ) : null}
      {(busyNow || job.status === 'signed_in' || job.status === 'planned') && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void post(`/jobs/${job.id}/cancel`)}
          className="text-sm text-muted underline"
        >
          {t('adminExportAgo.cancel')}
        </button>
      )}

      {job.report && (
        <section className="rounded-lg border border-border bg-surface-1 p-4">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold">
            <CheckCircle2 className="h-4 w-4 text-success" />
            {t('adminExportAgo.resultHeading')}
          </h2>
          <p className="mt-1 text-sm">
            {t('adminExportAgo.resultCounts', {
              sent: job.report.sent.length,
              skipped: job.report.skipped.length,
              failed: job.report.failed.length,
            })}
          </p>
          {job.report.failed.map((f) => (
            <p key={f.title} className="mt-1 text-sm text-danger">{f.title}: {f.error}</p>
          ))}
          {job.report.skipped.map((s) => (
            <p key={s.title} className="mt-1 text-xs text-muted">{s.title}: {exportMessageText(t, messageOf(s, 'reason'))}</p>
          ))}
          {messagesOf(job.report, 'notes').map((n, i) => (
            <p key={i} className="mt-1 text-xs text-muted">{exportMessageText(t, n)}</p>
          ))}
        </section>
      )}

      {!busyNow && ['succeeded', 'failed', 'cancelled'].includes(job.status) && (
        <a href="/admin/migrations/to-ago" className="text-sm underline">
          {t('adminExportAgo.startOver')}
        </a>
      )}
    </div>
  );
}

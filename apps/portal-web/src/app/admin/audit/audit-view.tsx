// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';

import { useT } from '@/lib/i18n/locale-context';

interface AuditEvent {
  id: string;
  at: string;
  actorUserId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  outcome: string;
  detail: Record<string, string | number | boolean>;
}

export function AuditView() {
  const t = useT();
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [exportFrom, setExportFrom] = useState('');
  const [exportTo, setExportTo] = useState('');
  const [exportFormat, setExportFormat] = useState<'csv' | 'json'>('csv');
  const exportHref = (() => {
    const qs = new URLSearchParams({ format: exportFormat });
    if (exportFrom) qs.set('from', exportFrom);
    if (exportTo) qs.set('to', exportTo);
    return `/api/portal/admin/audit/export?${qs.toString()}`;
  })();

  async function load(before?: string) {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: '50' });
      if (before) qs.set('before', before);
      const res = await fetch(`/api/portal/admin/audit?${qs.toString()}`);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as {
        events: AuditEvent[];
        nextBefore: string | null;
      };
      setEvents((prev) => (before ? [...prev, ...body.events] : body.events));
      setNextBefore(body.nextBefore);
    } catch {
      setError(t('adminAudit.loadFailed'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="w-full max-w-5xl pb-10 pt-4">
      <h1 className="text-xl font-semibold text-ink-0">{t('adminHome.cards.audit.title')}</h1>
      <p className="mt-2 max-w-2xl text-sm text-ink-1">{t('adminAudit.intro')}</p>
      <button
        type="button"
        className="mt-4 rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-60"
        onClick={() => void load()}
        disabled={loading}
      >
        {loading ? t('adminAudit.loading') : t('adminAudit.refresh')}
      </button>
      <section className="mt-8 max-w-2xl rounded-md border border-border p-4">
        <h2 className="text-sm font-semibold text-ink-0">{t('adminAudit.exportTitle')}</h2>
        <div className="mt-3 flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-ink-1">{t('adminAudit.exportFrom')}</span>
            <input
              type="date"
              className="rounded-md border border-border bg-surface px-2 py-1"
              value={exportFrom}
              onChange={(e) => setExportFrom(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ink-1">{t('adminAudit.exportTo')}</span>
            <input
              type="date"
              className="rounded-md border border-border bg-surface px-2 py-1"
              value={exportTo}
              onChange={(e) => setExportTo(e.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-ink-1">{t('adminAudit.exportFormat')}</span>
            <select
              className="rounded-md border border-border bg-surface px-2 py-1"
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value === 'json' ? 'json' : 'csv')}
            >
              <option value="csv">{t('adminAudit.exportCsv')}</option>
              <option value="json">{t('adminAudit.exportJson')}</option>
            </select>
          </label>
          <a
            href={exportHref}
            download
            className="rounded-md border border-border px-3 py-2 text-sm"
          >
            {t('adminAudit.exportButton')}
          </a>
        </div>
        <p className="mt-2 text-xs text-ink-1">{t('adminAudit.exportNote')}</p>
      </section>
      {error ? (
        <p className="mt-4 text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
      {events.length === 0 && !error ? (
        <p className="mt-6 text-sm text-ink-1">{t('adminAudit.empty')}</p>
      ) : null}
      {events.length > 0 ? (
        <div className="mt-6 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border text-ink-1">
                <th className="py-2 pr-3 font-medium">{t('adminAudit.when')}</th>
                <th className="py-2 pr-3 font-medium">{t('adminAudit.action')}</th>
                <th className="py-2 pr-3 font-medium">{t('adminAudit.actor')}</th>
                <th className="py-2 pr-3 font-medium">{t('adminAudit.target')}</th>
                <th className="py-2 font-medium">{t('adminAudit.outcome')}</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id} className="border-b border-border/60">
                  <td className="py-2 pr-3 whitespace-nowrap">{event.at}</td>
                  <td className="py-2 pr-3">{event.action}</td>
                  <td className="py-2 pr-3 font-mono text-xs">{event.actorUserId ?? '—'}</td>
                  <td className="py-2 pr-3 font-mono text-xs">
                    {event.targetType}:{event.targetId || '—'}
                  </td>
                  <td className="py-2">{event.outcome}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {nextBefore ? (
        <button
          type="button"
          className="mt-4 rounded-md border border-border px-3 py-2 text-sm"
          onClick={() => void load(nextBefore)}
          disabled={loading}
        >
          {t('adminAudit.more')}
        </button>
      ) : null}
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Loader2, Trash2 } from 'lucide-react';

import { useConfirm } from '@/components/dialog-provider';
import { formatBytes } from '@/lib/format-bytes';
import { useFormat } from '@/lib/i18n/format';
import { useT } from '@/lib/i18n/locale-context';
import {
  ARCHIVE_FORMAT,
  DOWNLOAD_LINK_MINUTES,
  LAYER_FORMATS,
  buildStartBody,
  isRunning,
  progressPercent,
  rowsForScope,
  serverMessage,
  type OrgExportRow,
} from '@/lib/org-export-ui';

const POLL_MS = 3000;

/**
 * Start, follow, download and delete exports. One component serves
 * both pages: `scope="org"` on the admin Export page (formats or the
 * whole-organization archive) and `scope="user"` on "Download my
 * items" (formats only). The API decides who may do what; this only
 * shows its sentences when it refuses.
 */
export function ExportView({ scope }: { scope: 'org' | 'user' }) {
  const t = useT();
  const fmt = useFormat();
  const confirm = useConfirm();
  const [rows, setRows] = useState<OrgExportRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<'layers' | 'archive'>('layers');
  const [formats, setFormats] = useState<string[]>(['geojson']);
  const [starting, setStarting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/portal/org-exports', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { exports: OrgExportRow[] };
      if (!mounted.current) return;
      setRows(rowsForScope(body.exports, scope));
      setLoadError(null);
    } catch {
      if (mounted.current) setLoadError(t('orgExport.loadError'));
    }
  }, [scope, t]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  // Follow a running export until it finishes.
  const anyRunning = rows?.some(isRunning) ?? false;
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [anyRunning, load]);

  async function readError(res: Response): Promise<string> {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* no body */
    }
    return serverMessage(body) ?? t('orgExport.actionError');
  }

  async function start() {
    const body = buildStartBody(scope, kind, formats);
    if (!body) {
      setError(t('orgExport.pickOne'));
      return;
    }
    setStarting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/portal/org-exports', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        setError(await readError(res));
        return;
      }
      await load();
    } catch {
      setError(t('orgExport.actionError'));
    } finally {
      setStarting(false);
    }
  }

  async function download(row: OrgExportRow) {
    setBusyId(row.id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/portal/org-exports/${row.id}/download-link`, {
        method: 'POST',
      });
      if (!res.ok) {
        setError(await readError(res));
        void load();
        return;
      }
      const { url } = (await res.json()) as { url: string };
      setNotice(t('orgExport.linkNote', { minutes: DOWNLOAD_LINK_MINUTES }));
      window.location.assign(url);
    } catch {
      setError(t('orgExport.actionError'));
    } finally {
      setBusyId(null);
    }
  }

  async function remove(row: OrgExportRow) {
    const ok = await confirm({
      title: t('orgExport.deleteTitle'),
      message: t('orgExport.deleteMessage'),
      confirmLabel: t('orgExport.delete'),
      variant: 'danger',
    });
    if (!ok) return;
    setBusyId(row.id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(`/api/portal/org-exports/${row.id}`, { method: 'DELETE' });
      if (!res.ok) {
        setError(await readError(res));
        return;
      }
      await load();
    } catch {
      setError(t('orgExport.actionError'));
    } finally {
      setBusyId(null);
    }
  }

  function toggle(f: string) {
    setFormats((cur) => (cur.includes(f) ? cur.filter((x) => x !== f) : [...cur, f]));
  }

  function describe(row: OrgExportRow): string {
    if (row.formats.includes(ARCHIVE_FORMAT)) return t('orgExport.kindArchive');
    return row.formats.map((f) => t(`orgExport.format.${f}`)).join(', ');
  }

  return (
    <div className="space-y-8">
      <section aria-labelledby="export-start" className="rounded-lg border border-border bg-surface-1 p-4 shadow-card">
        <h2 id="export-start" className="text-base font-semibold text-ink-0">
          {t('orgExport.startTitle')}
        </h2>

        {scope === 'org' ? (
          <div className="mt-3 space-y-2" role="radiogroup" aria-label={t('orgExport.startTitle')}>
            <label className="flex items-start gap-2 text-sm text-ink-1">
              <input
                type="radio"
                name="export-kind"
                checked={kind === 'layers'}
                onChange={() => setKind('layers')}
                className="mt-1"
              />
              <span>
                <span className="font-medium text-ink-0">{t('orgExport.kindLayers')}</span>
                <span className="block text-muted">{t('orgExport.kindLayersHelp')}</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm text-ink-1">
              <input
                type="radio"
                name="export-kind"
                checked={kind === 'archive'}
                onChange={() => setKind('archive')}
                className="mt-1"
              />
              <span>
                <span className="font-medium text-ink-0">{t('orgExport.kindArchive')}</span>
                <span className="block text-muted">{t('orgExport.kindArchiveHelp')}</span>
              </span>
            </label>
          </div>
        ) : null}

        {kind === 'layers' ? (
          <fieldset className="mt-4">
            <legend className="text-sm font-medium text-ink-0">{t('orgExport.formatsLegend')}</legend>
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
              {LAYER_FORMATS.map((f) => (
                <label key={f} className="flex items-center gap-2 text-sm text-ink-1">
                  <input
                    type="checkbox"
                    checked={formats.includes(f)}
                    onChange={() => toggle(f)}
                    data-testid={`export-format-${f}`}
                  />
                  {t(`orgExport.format.${f}`)}
                </label>
              ))}
            </div>
            <p className="mt-2 text-xs text-muted">{t('orgExport.formatsHelp')}</p>
          </fieldset>
        ) : null}

        <div className="mt-4 flex items-center gap-3">
          <button
            type="button"
            onClick={() => void start()}
            disabled={starting}
            data-testid="export-start"
            className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-60"
          >
            {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {t('orgExport.start')}
          </button>
        </div>
      </section>

      {error ? (
        <p role="alert" className="rounded-lg border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p role="status" className="rounded-lg border border-border bg-surface-2 px-4 py-3 text-sm text-ink-1">
          {notice}
        </p>
      ) : null}

      <section aria-labelledby="export-past">
        <h2 id="export-past" className="text-base font-semibold text-ink-0">
          {t('orgExport.pastTitle')}
        </h2>
        {loadError ? (
          <p role="alert" className="mt-3 text-sm text-danger">{loadError}</p>
        ) : rows === null ? (
          <p className="mt-3 text-sm text-muted">{t('orgExport.loading')}</p>
        ) : rows.length === 0 ? (
          <p className="mt-3 text-sm text-muted">{t('orgExport.empty')}</p>
        ) : (
          <ul className="mt-3 divide-y divide-border rounded-lg border border-border bg-surface-1">
            {rows.map((row) => {
              const pct = progressPercent(row);
              return (
                <li
                  key={row.id}
                  data-testid="export-row"
                  data-status={row.status}
                  className="flex flex-wrap items-center gap-3 px-4 py-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-ink-0">{describe(row)}</div>
                    <div className="text-xs text-muted">
                      {fmt.dateTime(row.createdAt)}
                      {row.sizeBytes !== null ? ` · ${formatBytes(row.sizeBytes)}` : ''}
                      {row.status === 'ready' && row.expiresAt
                        ? ` · ${t('orgExport.availableUntil', { date: fmt.date(row.expiresAt) })}`
                        : ''}
                    </div>
                    {isRunning(row) ? (
                      <div className="mt-2">
                        <div
                          className="h-1.5 w-full max-w-xs overflow-hidden rounded bg-surface-2"
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={pct ?? undefined}
                          aria-label={t('orgExport.progressLabel')}
                        >
                          <div className="h-full bg-accent" style={{ width: `${pct ?? 5}%` }} />
                        </div>
                        <div className="mt-1 text-xs text-muted">
                          {row.progress.note ??
                            (pct === null
                              ? t('orgExport.status.queued')
                              : t('orgExport.progressOf', {
                                  done: row.progress.done,
                                  total: row.progress.total,
                                }))}
                        </div>
                      </div>
                    ) : null}
                    {row.status === 'failed' && row.error ? (
                      <div className="mt-1 text-xs text-danger">{row.error}</div>
                    ) : null}
                  </div>
                  <span
                    data-testid="export-status"
                    className="rounded-full border border-border px-2 py-0.5 text-xs text-ink-1"
                  >
                    {t(`orgExport.status.${row.status}`)}
                  </span>
                  <div className="flex items-center gap-2">
                    {row.status === 'ready' ? (
                      <button
                        type="button"
                        onClick={() => void download(row)}
                        disabled={busyId === row.id}
                        data-testid="export-download"
                        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-3 text-sm text-ink-0 hover:bg-surface-2 disabled:opacity-60"
                      >
                        <Download className="h-4 w-4" />
                        {t('orgExport.download')}
                      </button>
                    ) : null}
                    {!isRunning(row) ? (
                      <button
                        type="button"
                        onClick={() => void remove(row)}
                        disabled={busyId === row.id}
                        data-testid="export-delete"
                        className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-sm text-danger hover:bg-danger/5 disabled:opacity-60"
                        aria-label={t('orgExport.delete')}
                      >
                        <Trash2 className="h-4 w-4" />
                        {t('orgExport.delete')}
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

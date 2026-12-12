// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';

import { formatBytes } from '@/lib/format-bytes';
import { formatDateTime } from '@/lib/i18n/format';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { TileDownloadPanel, type TileDownloadOverview } from './tile-download-panel';

export interface TileImportJob {
  id: string;
  fileName: string;
  mode: 'new' | 'replace';
  itemId: string | null;
  state: 'uploading' | 'finalizing' | 'done' | 'failed';
  bytesDone: number;
  sizeBytes: number;
  error: string | null;
}

export interface TileImportOverview {
  enabled: boolean;
  reason: 'not-configured' | null;
  files: Array<{ name: string; sizeBytes: number; modifiedAt: string }>;
  jobs: TileImportJob[];
  maxBytes: number;
}

interface LayerOption {
  id: string;
  title: string;
}

const API = '/api/portal/admin/tile-import';

const inputClass =
  'h-9 w-full rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30';

async function readJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string | string[] };
      if (body.message) msg = Array.isArray(body.message) ? body.message.join(' ') : body.message;
    } catch {
      /* keep the status */
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export function TileImportView({
  initial,
  download,
}: {
  initial: TileImportOverview;
  /** Null when the area download is unavailable (the page could not load it). */
  download?: TileDownloadOverview | null;
}) {
  const t = useT();
  const locale = useLocale();
  const [view, setView] = useState(initial);
  const [picked, setPicked] = useState<string | null>(null);
  const [mode, setMode] = useState<'new' | 'replace'>('new');
  const [title, setTitle] = useState('');
  const [layers, setLayers] = useState<LayerOption[] | null>(null);
  const [layerId, setLayerId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const running = view.jobs.some((j) => j.state === 'uploading' || j.state === 'finalizing');

  const reload = useCallback(async () => {
    try {
      setView(await readJson<TileImportOverview>(await fetch(API)));
    } catch {
      /* keep what is shown */
    }
  }, []);

  // Poll while an import runs, so the bar moves.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void reload(), 2000);
    return () => clearInterval(timer);
  }, [running, reload]);

  // Tile layers the admin may replace, loaded when Replace is chosen.
  useEffect(() => {
    if (mode !== 'replace' || layers) return;
    let cancelled = false;
    fetch('/api/portal/items?type=tile_layer&limit=200')
      .then((res) => readJson<{ items?: Array<{ id: string; title: string }> } | Array<{ id: string; title: string }>>(res))
      .then((body) => {
        if (cancelled) return;
        const list = Array.isArray(body) ? body : (body.items ?? []);
        setLayers(list.map((i) => ({ id: i.id, title: i.title })));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [mode, layers]);

  if (!view.enabled) {
    return (
      <div className="rounded-lg border border-border bg-surface-1 px-4 py-4 text-sm">
        <p className="font-medium">{t('adminTileImport.off')}</p>
        <p className="mt-1 text-muted">{t('adminTileImport.offHelp')}</p>
      </div>
    );
  }

  async function start() {
    if (!picked) return;
    setBusy(true);
    setError(null);
    try {
      await readJson(
        await fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            fileName: picked,
            mode,
            ...(mode === 'replace' ? { itemId: layerId } : {}),
            ...(mode === 'new' && title.trim() ? { title: title.trim() } : {}),
          }),
        }),
      );
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const stateLabel = (j: TileImportJob) =>
    j.state === 'uploading'
      ? t('adminTileImport.uploading')
      : j.state === 'finalizing'
        ? t('adminTileImport.finalizing')
        : j.state === 'done'
          ? t('adminTileImport.done')
          : t('adminTileImport.failed');

  const canStart =
    !!picked && !busy && !running && (mode === 'new' || layerId.length > 0);

  return (
    <div className="space-y-8">
      {download ? <TileDownloadPanel initial={download} onSettled={() => void reload()} /> : null}
      <section>
        <h2 className="mb-2 text-sm font-semibold">{t('adminTileImport.folderTitle')}</h2>
        {view.files.length === 0 ? (
          <p className="rounded-lg border border-border bg-surface-1 px-4 py-3 text-sm text-muted">
            {t('adminTileImport.folderEmpty')}
          </p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border">
            <table className="w-full text-left text-sm">
              <thead className="bg-surface-2 text-xs text-muted">
                <tr>
                  <th className="w-8 px-3 py-2" />
                  <th className="px-3 py-2 font-medium">{t('adminTileImport.colName')}</th>
                  <th className="px-3 py-2 font-medium">{t('adminTileImport.colSize')}</th>
                  <th className="px-3 py-2 font-medium">{t('adminTileImport.colModified')}</th>
                </tr>
              </thead>
              <tbody>
                {view.files.map((f) => (
                  <tr key={f.name} className="border-t border-border">
                    <td className="px-3 py-2">
                      <input
                        type="radio"
                        name="import-file"
                        checked={picked === f.name}
                        onChange={() => setPicked(f.name)}
                        aria-label={f.name}
                      />
                    </td>
                    <td className="px-3 py-2 font-mono text-xs">{f.name}</td>
                    <td className="px-3 py-2">{formatBytes(f.sizeBytes)}</td>
                    <td className="px-3 py-2 text-muted">{formatDateTime(f.modifiedAt, locale)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-2 text-xs text-muted">{t('adminTileImport.storageNote')}</p>
        <p className="mt-1 text-xs text-muted">
          {t('adminTileImport.largest', { size: formatBytes(view.maxBytes) })}
        </p>
      </section>

      {view.files.length > 0 ? (
        <section className="space-y-3">
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input type="radio" checked={mode === 'new'} onChange={() => setMode('new')} />
              {t('adminTileImport.importNew')}
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} />
              {t('adminTileImport.replace')}
            </label>
          </div>
          {mode === 'new' ? (
            <label className="block max-w-md text-sm">
              <span className="mb-1 block text-xs text-muted">{t('adminTileImport.titleLabel')}</span>
              <input
                className={inputClass}
                value={title}
                maxLength={200}
                placeholder={picked ?? ''}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
          ) : (
            <label className="block max-w-md text-sm">
              <span className="mb-1 block text-xs text-muted">{t('adminTileImport.replaceWith')}</span>
              <select className={inputClass} value={layerId} onChange={(e) => setLayerId(e.target.value)}>
                <option value="">{t('adminTileImport.pickLayer')}</option>
                {(layers ?? []).map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.title}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-xs text-muted">{t('adminTileImport.replaceHelp')}</span>
            </label>
          )}
          {error ? <p className="text-sm text-danger">{error}</p> : null}
          <button
            type="button"
            disabled={!canStart}
            onClick={() => void start()}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {busy ? t('adminTileImport.starting') : t('adminTileImport.start')}
          </button>
        </section>
      ) : null}

      <section>
        <h2 className="mb-2 text-sm font-semibold">{t('adminTileImport.jobsTitle')}</h2>
        {view.jobs.length === 0 ? (
          <p className="text-sm text-muted">{t('adminTileImport.noJobs')}</p>
        ) : (
          <ul className="space-y-3">
            {view.jobs.map((j) => {
              const pct = j.sizeBytes > 0 ? Math.min(100, Math.round((j.bytesDone / j.sizeBytes) * 100)) : 0;
              return (
                <li key={j.id} className="rounded-lg border border-border px-4 py-3 text-sm">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-mono text-xs">{j.fileName}</span>
                    <span className={j.state === 'failed' ? 'text-danger' : 'text-muted'}>{stateLabel(j)}</span>
                  </div>
                  {j.state === 'uploading' || j.state === 'finalizing' ? (
                    <div className="mt-2">
                      <div className="h-2 overflow-hidden rounded-full bg-surface-2">
                        <div className="h-full bg-accent" style={{ width: `${j.state === 'finalizing' ? 100 : pct}%` }} />
                      </div>
                      <p className="mt-1 text-xs text-muted">
                        {t('adminTileImport.progress', {
                          done: formatBytes(j.bytesDone),
                          total: formatBytes(j.sizeBytes),
                        })}
                      </p>
                    </div>
                  ) : null}
                  {j.state === 'failed' && j.error ? <p className="mt-1 text-xs text-danger">{j.error}</p> : null}
                  {j.state === 'done' && j.itemId ? (
                    <Link href={`/items/${j.itemId}`} className="mt-1 inline-block text-xs text-accent hover:underline">
                      {t('adminTileImport.open')}
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

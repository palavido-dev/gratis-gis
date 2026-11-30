// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2, Play, Plus, Save, Search, X } from 'lucide-react';

import { formatBytes } from '@/lib/format-bytes';
import { useT } from '@/lib/i18n/locale-context';
import { RegionMap } from '../geocoding/region-map';

export type RoutingStatus = 'none' | 'queued' | 'downloading' | 'building' | 'ready' | 'failed';
export type RoutingRefresh = 'off' | 'monthly' | 'quarterly';
type Mode = 'auto' | 'pedestrian' | 'bicycle';

export interface RoutingAdminView {
  locked: boolean;
  configured: boolean;
  serving: boolean;
  settings: {
    regions: Array<{ id: string; name: string; pbfUrl: string }>;
    refresh: RoutingRefresh;
    status: RoutingStatus;
    statusMessage: string | null;
    startedAt: string | null;
    builtAt: string | null;
    builtRegions: string[];
    tilesBytes: number | null;
    log: string[];
  };
}

interface RegionOption {
  id: string;
  name: string;
  path: string[];
}

interface TestResult {
  rings: Array<{ minutes: number }>;
  cached: boolean;
}

const API = '/api/portal/admin/routing';
const BUSY: RoutingStatus[] = ['queued', 'downloading', 'building'];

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

export function RoutingView({ initial }: { initial: RoutingAdminView }) {
  const t = useT();
  const [view, setView] = useState(initial);
  const [picked, setPicked] = useState<RegionOption[]>(
    initial.settings.regions.map((r) => ({ id: r.id, name: r.name, path: [] })),
  );
  const [refresh, setRefresh] = useState<RoutingRefresh>(initial.settings.refresh);
  const [regions, setRegions] = useState<RegionOption[] | null>(null);
  const [regionError, setRegionError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [pickMode, setPickMode] = useState<'list' | 'map'>('list');
  const [total, setTotal] = useState<number | null | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testLat, setTestLat] = useState('');
  const [testLon, setTestLon] = useState('');
  const [testMode, setTestMode] = useState<Mode>('auto');
  const [testMinutes, setTestMinutes] = useState('10');
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const s = view.settings;
  const busy = BUSY.includes(s.status);
  const readOnly = view.locked;

  useEffect(() => {
    let cancelled = false;
    fetch(`${API}/regions`)
      .then((res) => readJson<{ regions: RegionOption[] }>(res))
      .then((body) => {
        if (cancelled) return;
        setRegions(body.regions);
        setPicked((prev) => prev.map((p) => body.regions.find((r) => r.id === p.id) ?? p));
      })
      .catch((err: unknown) => {
        if (!cancelled) setRegionError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const pickedIds = picked.map((p) => p.id).join(',');
  useEffect(() => {
    if (!pickedIds) {
      setTotal(undefined);
      return;
    }
    let cancelled = false;
    fetch(`${API}/regions/size?ids=${encodeURIComponent(pickedIds)}`)
      .then((res) => readJson<{ sizes: Array<{ bytes: number | null }> }>(res))
      .then((body) => {
        if (cancelled) return;
        const known = body.sizes.every((x) => x.bytes !== null);
        setTotal(known ? body.sizes.reduce((a, x) => a + (x.bytes ?? 0), 0) : null);
      })
      .catch(() => {
        if (!cancelled) setTotal(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [pickedIds]);

  const reload = useCallback(async () => {
    setView(await readJson<RoutingAdminView>(await fetch(API)));
  }, []);
  useEffect(() => {
    if (!busy) return;
    const handle = setInterval(() => {
      void reload().catch(() => undefined);
    }, 4000);
    return () => clearInterval(handle);
  }, [busy, reload]);

  const matches = useMemo(() => {
    if (!regions) return [];
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    return regions
      .filter((r) => !picked.some((p) => p.id === r.id))
      .filter((r) => {
        const hay = `${r.name} ${r.path.join(' ')}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .slice(0, 30);
  }, [regions, query, picked]);

  const dirty = pickedIds !== s.regions.map((r) => r.id).join(',') || refresh !== s.refresh;

  async function save(): Promise<boolean> {
    setSaving(true);
    setError(null);
    try {
      setView(
        await readJson<RoutingAdminView>(
          await fetch(API, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ regions: picked.map((p) => ({ id: p.id })), refresh }),
          }),
        ),
      );
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveAndBuild() {
    if (dirty && !(await save())) return;
    setSaving(true);
    setError(null);
    try {
      setView(await readJson<RoutingAdminView>(await fetch(`${API}/build`, { method: 'POST' })));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function runTest() {
    setTestError(null);
    setTestResult(null);
    try {
      const qs = new URLSearchParams({
        lat: testLat.trim(),
        lon: testLon.trim(),
        mode: testMode,
        minutes: testMinutes.trim(),
      });
      setTestResult(await readJson<TestResult>(await fetch(`${API}/test?${qs.toString()}`)));
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
    }
  }

  const statusLabel: Record<RoutingStatus, string> = {
    none: t('adminRouting.statusNone'),
    queued: t('adminRouting.statusQueued'),
    downloading: t('adminRouting.statusDownloading'),
    building: t('adminRouting.statusBuilding'),
    ready: t('adminRouting.statusReady'),
    failed: t('adminRouting.statusFailed'),
  };

  return (
    <div className="space-y-6">
      {!view.configured ? (
        <p className="rounded-lg border border-border bg-surface-2 px-4 py-3 text-sm">
          {t('adminRouting.notConfigured')}
        </p>
      ) : null}
      {view.locked ? (
        <p className="rounded-lg border border-border bg-surface-2 px-4 py-3 text-sm">
          {t('adminRouting.locked')}
        </p>
      ) : null}
      <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-ink-0">
        {t('adminRouting.estimateNote')}
      </p>

      <section className="rounded-lg border border-border bg-surface-1 p-4">
        <h2 className="text-base font-semibold">{t('adminRouting.statusTitle')}</h2>
        <div className="mt-2 flex items-center gap-2 text-sm">
          {busy ? <Loader2 className="h-4 w-4 animate-spin text-accent" /> : null}
          <span className="font-medium">{statusLabel[s.status]}</span>
          {s.statusMessage ? <span className="text-muted">· {s.statusMessage}</span> : null}
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-muted">{t('adminRouting.serving')}</dt>
            <dd>{view.serving ? t('adminRouting.yes') : t('adminRouting.no')}</dd>
          </div>
          <div>
            <dt className="text-muted">{t('adminRouting.builtAt')}</dt>
            <dd>{s.builtAt ? new Date(s.builtAt).toLocaleString() : '-'}</dd>
          </div>
          <div>
            <dt className="text-muted">{t('adminRouting.dataSize')}</dt>
            <dd>{s.tilesBytes !== null ? formatBytes(s.tilesBytes) : '-'}</dd>
          </div>
          <div>
            <dt className="text-muted">{t('adminRouting.builtRegions')}</dt>
            <dd>{s.builtRegions.length > 0 ? s.builtRegions.join(', ') : '-'}</dd>
          </div>
        </dl>
        {s.log.length > 0 ? (
          <details className="mt-3" open={busy || s.status === 'failed'}>
            <summary className="cursor-pointer text-sm text-muted">{t('adminRouting.log')}</summary>
            <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-surface-2 p-2 text-xs">
              {s.log.join('\n')}
            </pre>
          </details>
        ) : null}
      </section>

      <section className="rounded-lg border border-border bg-surface-1 p-4">
        <h2 className="text-base font-semibold">{t('adminRouting.regionsTitle')}</h2>
        <p className="mt-1 text-sm text-muted">{t('adminRouting.regionsHelp')}</p>

        {picked.length > 0 ? (
          <ul className="mt-3 flex flex-wrap gap-2">
            {picked.map((p) => (
              <li
                key={p.id}
                className="flex items-center gap-1 rounded-full border border-border bg-surface-2 py-1 pl-3 pr-1 text-sm"
              >
                {p.name}
                {!readOnly ? (
                  <button
                    type="button"
                    aria-label={t('adminRouting.remove', { name: p.name })}
                    className="rounded-full p-1 hover:bg-surface-1"
                    onClick={() => setPicked((prev) => prev.filter((x) => x.id !== p.id))}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {total !== undefined ? (
          <p className="mt-2 text-sm text-muted">
            {total !== null
              ? t('adminRouting.downloadSize', { size: formatBytes(total) })
              : t('adminRouting.downloadSizeUnknown')}
          </p>
        ) : null}

        {!readOnly ? (
          <>
            <div role="tablist" className="mt-3 flex gap-1">
              {(['list', 'map'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="tab"
                  aria-selected={pickMode === m}
                  className={`rounded-md px-2 py-1 text-xs ${
                    pickMode === m ? 'bg-accent/10 font-medium text-accent' : 'text-muted hover:bg-surface-2'
                  }`}
                  onClick={() => setPickMode(m)}
                >
                  {m === 'list' ? t('adminRouting.pickList') : t('adminRouting.pickMap')}
                </button>
              ))}
            </div>
            {pickMode === 'map' ? (
              <RegionMap
                outlinesUrl={`${API}/regions/outlines`}
                pickedIds={picked.map((p) => p.id)}
                onAdd={(r) =>
                  setPicked((prev) =>
                    prev.some((p) => p.id === r.id)
                      ? prev
                      : [...prev, regions?.find((x) => x.id === r.id) ?? { id: r.id, name: r.name, path: [] }],
                  )
                }
              />
            ) : (
              <div className="mt-3">
                <label className="relative block">
                  <Search className="pointer-events-none absolute left-2 top-2.5 h-4 w-4 text-muted" />
                  <input
                    className={`${inputClass} pl-8`}
                    placeholder={t('adminRouting.searchPlaceholder')}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label={t('adminRouting.searchPlaceholder')}
                  />
                </label>
                {regionError ? <p className="mt-2 text-sm text-danger">{regionError}</p> : null}
                {regions === null && !regionError ? (
                  <p className="mt-2 text-sm text-muted">{t('adminRouting.loadingRegions')}</p>
                ) : null}
                {matches.length > 0 ? (
                  <ul className="mt-2 max-h-72 divide-y divide-border overflow-auto rounded-md border border-border">
                    {matches.map((r) => (
                      <li key={r.id}>
                        <button
                          type="button"
                          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-surface-2"
                          onClick={() => {
                            setPicked((prev) => [...prev, r]);
                            setQuery('');
                          }}
                        >
                          <span>
                            <span className="font-medium">{r.name}</span>
                            {r.path.length > 0 ? (
                              <span className="ml-2 text-muted">{r.path.join(' / ')}</span>
                            ) : null}
                          </span>
                          <Plus className="h-4 w-4 shrink-0 text-muted" />
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            )}
          </>
        ) : null}

        <label className="mt-4 flex items-center gap-2 text-sm">
          <span>{t('adminRouting.refresh')}</span>
          <select
            className="h-9 rounded-md border border-border bg-surface-1 px-2 text-sm"
            value={refresh}
            disabled={readOnly}
            onChange={(e) => setRefresh(e.target.value as RoutingRefresh)}
          >
            <option value="off">{t('adminRouting.refreshOff')}</option>
            <option value="monthly">{t('adminRouting.refreshMonthly')}</option>
            <option value="quarterly">{t('adminRouting.refreshQuarterly')}</option>
          </select>
        </label>
      </section>

      {error ? (
        <p className="rounded-lg border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger">{error}</p>
      ) : null}

      {!readOnly ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground disabled:opacity-50"
            disabled={saving || busy || picked.length === 0}
            onClick={() => void saveAndBuild()}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {s.status === 'ready' || s.builtAt ? t('adminRouting.rebuild') : t('adminRouting.build')}
          </button>
          <button
            type="button"
            className="inline-flex h-9 items-center gap-2 rounded-md border border-border px-3 text-sm disabled:opacity-50"
            disabled={saving || !dirty}
            onClick={() => void save()}
          >
            <Save className="h-4 w-4" />
            {t('adminRouting.saveOnly')}
          </button>
        </div>
      ) : null}

      <section className="rounded-lg border border-border bg-surface-1 p-4">
        <h2 className="text-base font-semibold">{t('adminRouting.testTitle')}</h2>
        <p className="mt-1 text-sm text-muted">{t('adminRouting.testHelp')}</p>
        <form
          className="mt-3 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void runTest();
          }}
        >
          <label className="text-sm">
            <span className="block text-muted">{t('adminRouting.testLat')}</span>
            <input className={`${inputClass} w-32`} inputMode="decimal" value={testLat} onChange={(e) => setTestLat(e.target.value)} />
          </label>
          <label className="text-sm">
            <span className="block text-muted">{t('adminRouting.testLon')}</span>
            <input className={`${inputClass} w-32`} inputMode="decimal" value={testLon} onChange={(e) => setTestLon(e.target.value)} />
          </label>
          <label className="text-sm">
            <span className="block text-muted">{t('adminRouting.testMode')}</span>
            <select
              className="h-9 rounded-md border border-border bg-surface-1 px-2 text-sm"
              value={testMode}
              onChange={(e) => setTestMode(e.target.value as Mode)}
            >
              <option value="auto">{t('adminRouting.modeAuto')}</option>
              <option value="pedestrian">{t('adminRouting.modeWalk')}</option>
              <option value="bicycle">{t('adminRouting.modeBike')}</option>
            </select>
          </label>
          <label className="text-sm">
            <span className="block text-muted">{t('adminRouting.testMinutes')}</span>
            <input className={`${inputClass} w-24`} value={testMinutes} onChange={(e) => setTestMinutes(e.target.value)} />
          </label>
          <button
            type="submit"
            className="inline-flex h-9 items-center rounded-md border border-border px-3 text-sm disabled:opacity-50"
            disabled={!view.serving || !testLat.trim() || !testLon.trim()}
          >
            {t('adminRouting.testButton')}
          </button>
        </form>
        {!view.serving ? <p className="mt-2 text-sm text-muted">{t('adminRouting.testNotServing')}</p> : null}
        {testError ? <p className="mt-2 text-sm text-danger">{testError}</p> : null}
        {testResult ? (
          <p className="mt-2 text-sm">
            {t('adminRouting.testOk', { times: testResult.rings.map((r) => r.minutes).join(', ') })}
          </p>
        ) : null}
      </section>
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';

import { useT } from '@/lib/i18n/locale-context';

interface MapTilesView {
  maxFeatures: number;
  defaultMaxFeatures: number;
  min: number;
  max: number;
  saved: boolean;
}

/** Admin setting: most features drawn per map tile. */
function MapTilesSection({ disabled }: { disabled: boolean }) {
  const t = useT();
  const [view, setView] = useState<MapTilesView | null>(null);
  const [text, setText] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void fetch('/api/portal/admin/map-tiles')
      .then((r) => (r.ok ? (r.json() as Promise<MapTilesView>) : null))
      .then((v) => {
        if (v) {
          setView(v);
          setText(String(v.maxFeatures));
        }
      })
      .catch(() => undefined);
  }, []);

  async function save(value: number | null) {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const res = await fetch('/api/portal/admin/map-tiles', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ maxFeatures: value }),
      });
      if (!res.ok) {
        let detail = '';
        try {
          const b = (await res.json()) as { message?: string | string[] };
          detail = Array.isArray(b.message) ? b.message.join(' ') : (b.message ?? '');
        } catch {
          /* not JSON */
        }
        throw new Error(detail || t('opsPage.failed'));
      }
      const v = (await res.json()) as MapTilesView;
      setView(v);
      setText(String(v.maxFeatures));
      setNote(t('opsPage.tilesSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('opsPage.failed'));
    } finally {
      setBusy(false);
    }
  }

  if (!view) return null;
  const n = Number(text);
  const valid = Number.isInteger(n) && n >= view.min && n <= view.max;
  return (
    <section>
      <h2 className="text-sm font-medium">{t('opsPage.tilesTitle')}</h2>
      <p className="mt-1 text-sm text-ink-1">{t('opsPage.tilesHint')}</p>
      <p className="mt-1 text-sm text-ink-1">{t('opsPage.tilesEffect')}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="text-sm" htmlFor="tiles-max">
          {t('opsPage.tilesLabel')}
        </label>
        <input
          id="tiles-max"
          type="number"
          inputMode="numeric"
          min={view.min}
          max={view.max}
          step={1000}
          value={text}
          disabled={disabled || busy}
          onChange={(e) => setText(e.target.value)}
          className="w-28 rounded-md border border-border bg-surface-0 px-2 py-1.5 text-sm"
        />
        <button
          type="button"
          className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-60"
          disabled={disabled || busy || !valid}
          onClick={() => void save(n)}
        >
          {t('opsPage.tilesSave')}
        </button>
        <button
          type="button"
          className="rounded-md border border-border px-3 py-2 text-sm disabled:opacity-60"
          disabled={disabled || busy || !view.saved}
          onClick={() => void save(null)}
        >
          {t('opsPage.tilesReset', { count: view.defaultMaxFeatures })}
        </button>
      </div>
      <p className="mt-1 text-xs text-muted">
        {t('opsPage.tilesRange', { min: view.min, max: view.max })}
      </p>
      {note ? <p className="mt-1 text-sm text-ink-1">{note}</p> : null}
      {error ? (
        <p className="mt-1 text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function OperationsView({
  operator,
  writesDisabled = false,
}: {
  operator: boolean;
  writesDisabled?: boolean;
}) {
  const t = useT();
  const [readiness, setReadiness] = useState<string | null>(null);
  const [maintenance, setMaintenance] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(path: string, init: RequestInit | undefined, assign: (text: string) => void) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(path, init);
      const text = await res.text();
      if (!res.ok) throw new Error(text.slice(0, 180) || String(res.status));
      assign(text);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('opsPage.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="w-full max-w-3xl space-y-8 pb-10 pt-4">
      <div>
        <h1 className="text-xl font-semibold text-ink-0">{t('adminHome.cards.health.title')}</h1>
        <p className="mt-2 text-sm text-ink-1">{t('opsPage.intro')}</p>
      </div>
      {!operator ? <p className="text-sm text-ink-1">{t('opsPage.operatorOnly')}</p> : null}
      {error ? (
        <p className="text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
      {operator ? (
        <>
          <section>
            <h2 className="text-sm font-medium">{t('opsPage.readiness')}</h2>
            <button
              type="button"
              className="mt-2 rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-60"
              disabled={busy}
              onClick={() => void run('/api/portal/admin/readiness', undefined, setReadiness)}
            >
              {t('opsPage.check')}
            </button>
            {readiness ? <pre className="mt-3 overflow-x-auto text-xs">{readiness}</pre> : null}
          </section>
          <section>
            <h2 className="text-sm font-medium">{t('opsPage.maintenance')}</h2>
            <p className="mt-1 text-sm text-ink-1">{t('opsPage.maintenanceHint')}</p>
            {writesDisabled ? (
              <p className="mt-2 text-sm text-muted">{t('opsPage.backupUiDisabled')}</p>
            ) : (
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  className="rounded-md border border-border px-3 py-2 text-sm"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      '/api/portal/admin/maintenance',
                      {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ active: true }),
                      },
                      setMaintenance,
                    )
                  }
                >
                  {t('opsPage.maintenanceOn')}
                </button>
                <button
                  type="button"
                  className="rounded-md border border-border px-3 py-2 text-sm"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      '/api/portal/admin/maintenance',
                      {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ active: false }),
                      },
                      setMaintenance,
                    )
                  }
                >
                  {t('opsPage.maintenanceOff')}
                </button>
              </div>
            )}
            {maintenance ? <pre className="mt-3 overflow-x-auto text-xs">{maintenance}</pre> : null}
          </section>
          <MapTilesSection disabled={writesDisabled} />
        </>
      ) : null}
    </div>
  );
}

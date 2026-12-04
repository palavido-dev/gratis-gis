// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useMemo, useState } from 'react';
import { Check, Loader2, Search, Table2 } from 'lucide-react';
import type { DataCollectionTarget, DataLayerData, Item } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';

interface Sublayer {
  key: string;
  label: string;
  geometryType: string | null;
}

/**
 * The form-first half of the data collection wizard: pick the layers
 * and tables the collection collects into, instead of a map.
 *
 * A layer with several sublayers shows each one, with whether it is a
 * table or has a shape, because the choice matters: a shaped layer
 * always asks for a location, a table never does.
 */
export function DataCollectionTargetsBuilder({
  value,
  onChange,
}: {
  value: DataCollectionTarget[];
  onChange: (next: DataCollectionTarget[]) => void;
}) {
  const t = useT();
  const [layers, setLayers] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [sublayers, setSublayers] = useState<Record<string, Sublayer[]>>({});

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch('/api/portal/items?type=data_layer&lite=1', {
          signal: controller.signal,
        });
        if (!res.ok) {
          setError(t('dataCollectionTargets.loadFailed', { status: String(res.status) }));
          return;
        }
        const rows = (await res.json()) as Item[];
        rows.sort(
          (a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime(),
        );
        setLayers(rows);
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
        setError(t('dataCollectionTargets.loadFailed', { status: '0' }));
      }
    })();
    return () => controller.abort();
  }, [t]);

  // The sublayers of every layer the author has touched, read once.
  async function expand(item: Item) {
    if (sublayers[item.id]) return;
    try {
      const res = await fetch(`/api/portal/items/${item.id}`);
      if (!res.ok) return;
      const full = (await res.json()) as Item<DataLayerData>;
      const data = full.data as DataLayerData | undefined;
      const subs: Sublayer[] =
        data && data.version === 3
          ? data.layers.map((l) => ({
              key: l.id,
              label: l.label ?? l.id,
              geometryType: l.geometryType,
            }))
          : [];
      setSublayers((prev) => ({ ...prev, [item.id]: subs }));
    } catch {
      /* the row stays collapsed; the author can tap it again */
    }
  }

  const picked = (id: string, key: string | undefined) =>
    value.some((v) => v.dataLayerId === id && v.layerKey === key);

  function toggle(id: string, key: string | undefined) {
    if (picked(id, key)) {
      onChange(value.filter((v) => !(v.dataLayerId === id && v.layerKey === key)));
    } else {
      onChange([...value, key ? { dataLayerId: id, layerKey: key } : { dataLayerId: id }]);
    }
  }

  const filtered = useMemo(() => {
    if (!layers) return null;
    const term = q.trim().toLowerCase();
    return term ? layers.filter((l) => (l.title ?? '').toLowerCase().includes(term)) : layers;
  }, [layers, q]);

  return (
    <section className="space-y-3 rounded-md border border-border bg-surface-1 p-4">
      <header className="flex items-center gap-2">
        <Table2 className="h-4 w-4 text-accent" />
        <h2 className="text-sm font-semibold">{t('dataCollectionTargets.title')}</h2>
      </header>
      <p className="text-xs text-muted">{t('dataCollectionTargets.intro')}</p>
      <label className="flex items-center gap-2 rounded-md border border-border bg-surface-0 px-2 focus-within:border-accent">
        <Search className="h-4 w-4 text-muted" />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('dataCollectionTargets.searchPlaceholder')}
          className="h-9 flex-1 bg-transparent text-sm text-ink-0 outline-hidden placeholder:text-muted"
        />
      </label>
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
      {!layers ? (
        <div className="flex items-center gap-2 text-xs text-muted">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t('dataCollectionTargets.loading')}
        </div>
      ) : filtered && filtered.length === 0 ? (
        <p className="rounded-md border border-dashed border-border bg-surface-0 px-3 py-4 text-center text-xs text-muted">
          {t('dataCollectionTargets.none')}
        </p>
      ) : (
        <ul className="max-h-80 divide-y divide-border overflow-y-auto rounded-md border border-border bg-surface-0">
          {(filtered ?? []).map((item) => {
            const subs = sublayers[item.id];
            return (
              <li key={item.id}>
                {/* A layer with no v3 sublayers is a single target. */}
                <button
                  type="button"
                  onClick={() => {
                    void expand(item);
                    if (subs === undefined) return;
                    if (subs.length === 0) toggle(item.id, undefined);
                  }}
                  className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-surface-2"
                >
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-0">
                    {item.title}
                  </span>
                  {subs === undefined ? (
                    <span className="text-2xs text-muted">{t('dataCollectionTargets.show')}</span>
                  ) : subs.length === 0 ? (
                    <span className="text-2xs text-muted">
                      {picked(item.id, undefined)
                        ? t('dataCollectionTargets.added')
                        : t('dataCollectionTargets.add')}
                    </span>
                  ) : null}
                </button>
                {subs && subs.length > 0 ? (
                  <ul className="border-t border-border bg-surface-1">
                    {subs.map((s) => {
                      const on = picked(item.id, s.key);
                      return (
                        <li key={s.key}>
                          <button
                            type="button"
                            onClick={() => toggle(item.id, s.key)}
                            className={`flex w-full items-center gap-3 px-6 py-1.5 text-left hover:bg-surface-2 ${
                              on ? 'bg-accent/10' : ''
                            }`}
                          >
                            <span
                              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border ${
                                on
                                  ? 'border-accent bg-accent text-accent-foreground'
                                  : 'border-border bg-surface-1'
                              }`}
                            >
                              {on ? <Check className="h-3 w-3" /> : null}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-sm">{s.label}</span>
                            <span className="text-2xs text-muted">
                              {s.geometryType === null
                                ? t('dataCollectionTargets.table')
                                : t('dataCollectionTargets.needsLocation')}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs text-muted">
        {t('dataCollectionTargets.count', { count: String(value.length) })}
      </p>
    </section>
  );
}

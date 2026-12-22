// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { customersCsv } from '@/lib/network-csv';
import type { CustomersAffected, Spot, TraceKind, TraceResponse, ValveOut } from './types';

interface Props {
  water: boolean;
  kind: TraceKind;
  onKind: (k: TraceKind) => void;
  result: TraceResponse | null;
  error: string | null;
  hasSpot: boolean;
  broken: string[];
  /** The number each valve has for the crew; steady across "will not turn" re-traces. */
  numbers: Readonly<Record<string, number>>;
  onToggleBroken: (valveId: string) => void;
  onShow: (spot: Spot) => void;
  /** All the affected customers (not the short list on screen), for a download. */
  onFetchAllCustomers: () => Promise<CustomersAffected | null | undefined>;
}

export function TracePanel({ water, kind, onKind, result, error, hasSpot, broken, numbers, onToggleBroken, onShow, onFetchAllCustomers }: Props) {
  const t = useT();
  const kinds: { value: TraceKind; label: string }[] = [
    { value: 'isolate', label: t('network.trace.shutOff') },
    { value: 'connected', label: t('network.trace.connected') },
    ...(water
      ? []
      : [
          { value: 'upstream' as const, label: t('network.trace.upstream') },
          { value: 'downstream' as const, label: t('network.trace.downstream') },
        ]),
  ];
  const km = result ? result.lengthMetres : 0;
  return (
    <section className="space-y-3 rounded-md border border-border bg-surface p-3">
      <h2 className="text-base font-semibold text-ink-1">{t('network.trace.title')}</h2>
      <div role="radiogroup" aria-label={t('network.trace.title')} className="flex flex-wrap gap-1">
        {kinds.map((k) => (
          <button
            key={k.value}
            type="button"
            role="radio"
            aria-checked={kind === k.value}
            onClick={() => onKind(k.value)}
            className={`rounded-md border px-2 py-1 text-sm ${kind === k.value ? 'border-accent bg-accent/10 text-ink-1' : 'border-border text-muted'}`}
          >
            {k.label}
          </button>
        ))}
      </div>
      {!hasSpot ? <p className="text-sm text-muted">{t('network.trace.clickHint')}</p> : null}
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      {result ? (
        <div className="space-y-3 text-sm">
          <p className="text-ink-1">
            {t('network.trace.summary', { count: result.pipeIds.length, shown: result.pipeIds.length.toLocaleString(), length: Math.round(km).toLocaleString() })}
          </p>
          {result.kind === 'isolate' ? (
            <>
              <ValveList
                title={t('network.trace.toClose', { count: result.valvesToClose.length })}
                valves={result.valvesToClose}
                labels={result.labels.valves}
                numbers={numbers}
                numbered
                broken={broken}
                onToggleBroken={onToggleBroken}
                onShow={onShow}
              />
              {result.widenedAcross.length ? (
                <ValveList title={t('network.trace.widened')} valves={result.widenedAcross} labels={result.labels.valves} numbers={numbers} broken={broken} onToggleBroken={onToggleBroken} onShow={onShow} />
              ) : null}
              {result.alreadyClosed.length ? (
                <ValveList title={t('network.trace.alreadyClosed')} valves={result.alreadyClosed} labels={result.labels.valves} numbers={numbers} onShow={onShow} />
              ) : null}
              {result.endOfLine.length ? (
                <ValveList title={t('network.trace.endOfLine')} valves={result.endOfLine} labels={result.labels.valves} numbers={numbers} endLine onShow={onShow} />
              ) : null}
              {result.warnings.map((w) => {
                const name = warningValveName(result, w.valveId, numbers, t);
                const spot = [...result.valvesToClose, ...result.endOfLine, ...result.widenedAcross, ...result.alreadyClosed].find((v) => v.id === w.valveId);
                return (
                  <p key={`${w.kind}:${w.valveId}`} className="rounded bg-surface-2 p-2 text-xs text-ink-1">
                    {w.kind === 'ambiguousValve'
                      ? t('network.trace.warnAmbiguous', { valve: name })
                      : t('network.trace.warnGap', { valve: name, distance: w.distance.toFixed(1) })}
                    {spot ? (
                      <button type="button" className="ml-2 text-accent underline" onClick={() => onShow(spot)}>
                        {t('network.check.showOnMap')}
                      </button>
                    ) : null}
                  </p>
                );
              })}
            </>
          ) : null}
          {result.customers ? <CustomersSection customers={result.customers} onShow={onShow} onFetchAll={onFetchAllCustomers} /> : null}
          <p className="text-xs text-muted">{result.notes?.customers === 'included' ? t('network.trace.sourcesNotIncluded') : t('network.trace.notIncluded')}</p>
        </div>
      ) : null}
    </section>
  );
}

type T = (k: string, p?: Record<string, string | number>) => string;

/**
 * What a warning calls a valve: its own name, else the number it has in the lists and on the map, so a crew
 * with several valves to close can tell which one is meant. Never a record id.
 */
function warningValveName(result: TraceResponse, id: string, numbers: Readonly<Record<string, number>>, t: T): string {
  const label = result.labels.valves[id];
  if (label) return t('network.name.valve', { label });
  const n = numbers[id];
  if (n === undefined) return t('network.name.valveSome');
  return result.endOfLine.some((v) => v.id === id) ? t('network.trace.endValveNumber', { n }) : t('network.trace.valveNumber', { n });
}

function ValveList(props: {
  title: string;
  valves: ValveOut[];
  labels: Record<string, string>;
  numbers: Readonly<Record<string, number>>;
  numbered?: boolean;
  endLine?: boolean;
  broken?: string[];
  onToggleBroken?: (id: string) => void;
  onShow: (spot: Spot) => void;
}) {
  const t = useT();
  return (
    <div>
      <h3 className="font-medium text-ink-1">{props.title}</h3>
      <ul className="mt-1 space-y-1">
        {props.valves.map((v) => (
          <li key={v.id} className="flex items-center justify-between gap-2">
            <button type="button" className="truncate text-left text-accent underline" onClick={() => props.onShow(v)}>
              {props.numbered && props.numbers[v.id] !== undefined ? `${props.numbers[v.id]}. ` : ''}
              {props.labels[v.id] ??
                (props.numbers[v.id] === undefined
                  ? t('network.name.valveSome')
                  : props.endLine
                    ? t('network.trace.endValveNumber', { n: props.numbers[v.id] ?? 0 })
                    : t('network.trace.valveNumber', { n: props.numbers[v.id] ?? 0 }))}
            </button>
            {props.onToggleBroken ? (
              <button type="button" className="shrink-0 text-xs text-muted underline" onClick={() => props.onToggleBroken?.(v.id)}>
                {props.broken?.includes(v.id) ? t('network.trace.turnsAfterAll') : t('network.trace.wontTurn')}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function CustomersSection({ customers, onShow, onFetchAll }: { customers: CustomersAffected; onShow: (spot: Spot) => void; onFetchAll: () => Promise<CustomersAffected | null | undefined> }) {
  const t = useT();
  const columns = Object.keys(customers.sums);
  const [column, setColumn] = useState('');
  const chosen = columns.includes(column) ? column : '';
  const [busy, setBusy] = useState(false);
  const [capped, setCapped] = useState<{ shown: number; count: number } | null>(null);
  const [failed, setFailed] = useState(false);
  async function download() {
    setBusy(true);
    setFailed(false);
    // The list on screen is short; the file gets everyone the server will send. A failed ask says so rather than hand over a short file.
    let all = customers;
    if (customers.truncated) {
      const fetched = await onFetchAll();
      if (!fetched) {
        setBusy(false);
        setFailed(true);
        return;
      }
      all = fetched;
    }
    setBusy(false);
    const note = all.truncated ? t('network.trace.csvCapped', { shown: all.list.length.toLocaleString(), count: all.count.toLocaleString() }) : undefined;
    setCapped(note ? { shown: all.list.length, count: all.count } : null);
    const csv = customersCsv(all, { id: 'id', name: t('network.trace.csvName'), lon: t('network.trace.csvLon'), lat: t('network.trace.csvLat') }, note);
    const url = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'customers.csv';
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <div className="space-y-1" data-testid="network-customers">
      <h3 className="font-medium text-ink-1">{t('network.trace.customersTitle', { count: customers.count.toLocaleString() })}</h3>
      {columns.length > 0 ? (
        <label className="flex items-center gap-2 text-xs">
          <span className="text-muted">{t('network.trace.addUp')}</span>
          <select className="rounded-md border border-border bg-surface px-1 py-0.5" value={chosen} onChange={(e) => setColumn(e.target.value)}>
            <option value="">{t('network.trace.addUpNone')}</option>
            {columns.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          {chosen ? <span className="text-ink-1">{t('network.trace.sumLine', { field: chosen, total: Math.round((customers.sums[chosen] ?? 0) * 100) / 100 })}</span> : null}
        </label>
      ) : null}
      {customers.count > 0 ? (
        <button type="button" disabled={busy} className="text-xs text-accent underline disabled:opacity-50" onClick={() => void download()}>
          {t('network.trace.downloadCsv')}
        </button>
      ) : null}
      {customers.count > 50 ? <p className="text-xs text-muted">{t('network.trace.customersTruncated', { shown: Math.min(50, customers.list.length).toLocaleString(), count: customers.count.toLocaleString() })}</p> : null}
      {failed ? <p className="text-xs text-danger">{t('network.trace.csvFailed')}</p> : null}
      {capped ? <p className="text-xs text-ink-1">{t('network.trace.csvCapped', { shown: capped.shown.toLocaleString(), count: capped.count.toLocaleString() })}</p> : null}
      <ul className="max-h-40 space-y-0.5 overflow-auto text-xs">
        {customers.list.slice(0, 50).map((c) => (
          <li key={c.id}>
            <button type="button" className="text-left text-accent underline" onClick={() => onShow(c)}>
              {c.label ?? c.id}
            </button>
          </li>
        ))}
      </ul>
      {customers.uncounted > 0 ? <p className="text-xs text-ink-1">{t('network.trace.customersUncounted', { count: customers.uncounted, shown: customers.uncounted.toLocaleString() })}</p> : null}
    </div>
  );
}

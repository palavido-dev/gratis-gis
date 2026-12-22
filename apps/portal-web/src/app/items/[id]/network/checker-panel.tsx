// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import { errorText } from './types';
import type { CheckResponse, Finding, Labels, Spot, StoredLinkView } from './types';

interface Props {
  itemId: string;
  check: CheckResponse | null;
  loading: boolean;
  error: string | null;
  links: StoredLinkView[];
  canEdit: boolean;
  onFocus: (spot: Spot) => void;
  onChanged: (links: StoredLinkView[]) => void;
  onDismissed: () => void;
}

const SHOWN = 30;

export function CheckerPanel({ itemId, check, loading, error, links, canEdit, onFocus, onChanged, onDismissed }: Props) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [all, setAll] = useState(false);

  async function call(key: string, url: string, init: RequestInit, onOk: (res: Response) => Promise<void>) {
    setBusy(key);
    setActionError(null);
    try {
      const res = await fetch(url, { ...init, headers: { 'content-type': 'application/json' } });
      if (!res.ok) {
        setActionError(await errorText(res, t('network.check.actionFailed')));
        return;
      }
      await onOk(res);
    } catch {
      setActionError(t('network.check.actionFailed'));
    } finally {
      setBusy(null);
    }
  }

  const connect = (f: Extract<Finding, { kind: 'nearMiss' }>) =>
    call(
      f.key,
      `/api/portal/networks/${itemId}/links`,
      {
        method: 'POST',
        body: JSON.stringify({ from: { pipeId: f.pipeId, end: f.end }, to: { pipeId: f.otherPipeId, position: f.position } }),
      },
      async (res) => {
        const link = (await res.json()) as StoredLinkView;
        onChanged([...links, link]);
      },
    );

  const dismiss = (f: Finding) =>
    call(f.key, `/api/portal/networks/${itemId}/dismissals`, { method: 'POST', body: JSON.stringify({ key: f.key, dismissed: true }) }, async () => onDismissed());

  const removeLink = (id: string) =>
    call(`link:${id}`, `/api/portal/networks/${itemId}/links/${id}`, { method: 'DELETE' }, async () => onChanged(links.filter((l) => l.id !== id)));

  const findings = check?.findings ?? [];
  const list = all ? findings : findings.slice(0, SHOWN);

  return (
    <section className="space-y-3 rounded-md border border-border bg-surface p-3">
      <h2 className="flex items-center gap-2 text-base font-semibold text-ink-1">
        {t('network.check.title')}
        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
      </h2>
      {error ? <p className="text-sm text-danger">{error}</p> : null}
      {check ? (
        <p className="text-sm text-ink-1">
          {check.summary.connectedPercent !== null
            ? t('network.check.connectedPercent', { percent: check.summary.connectedPercent.toFixed(1) })
            : t('network.check.pipeCount', { count: check.summary.pipes, shown: check.summary.pipes.toLocaleString() })}
          {check.summary.linksApplied > 0 ? ` ${t('network.check.linksApplied', { count: check.summary.linksApplied })}` : ''}
        </p>
      ) : null}
      {check && findings.length === 0 ? <p className="text-sm text-muted">{t('network.check.allGood')}</p> : null}
      {actionError ? <p className="text-sm text-danger">{actionError}</p> : null}
      <ul className="space-y-2">
        {list.map((f) => (
          <li key={f.key} className="rounded border border-border p-2 text-sm">
            <p className="text-ink-1">{describe(f, t, check?.labels ?? { pipes: {}, valves: {} })}</p>
            {f.impact > 0 ? <p className="text-xs text-muted">{t('network.finding.impact', { length: Math.round(f.impact).toLocaleString() })}</p> : null}
            <div className="mt-1 flex flex-wrap gap-3 text-xs">
              {f.lon !== undefined && f.lat !== undefined ? (
                <button type="button" className="text-accent underline" onClick={() => onFocus({ lon: f.lon as number, lat: f.lat as number })}>
                  {t('network.check.showOnMap')}
                </button>
              ) : null}
              {canEdit && f.kind === 'nearMiss' ? (
                <button type="button" disabled={busy === f.key} className="text-accent underline" onClick={() => void connect(f)}>
                  {t('network.check.connect')}
                </button>
              ) : null}
              {canEdit && f.kind === 'staleLink' && links.some((l) => `link:${l.id}` === f.key) ? (
                <button type="button" disabled={busy === f.key} className="text-accent underline" onClick={() => void removeLink(f.key.slice('link:'.length))}>
                  {t('network.links.remove')}
                </button>
              ) : null}
              {canEdit && f.kind !== 'staleLink' ? (
                <button type="button" disabled={busy === f.key} className="text-muted underline" onClick={() => void dismiss(f)}>
                  {t('network.check.fine')}
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {findings.length > SHOWN && !all ? (
        <button type="button" className="text-sm text-accent underline" onClick={() => setAll(true)}>
          {t('network.check.showAll', { count: findings.length })}
        </button>
      ) : null}
      {check && check.dismissedCount > 0 ? <p className="text-xs text-muted">{t('network.check.dismissed', { count: check.dismissedCount })}</p> : null}

      {links.length > 0 ? (
        <div className="border-t border-border pt-2">
          <h3 className="text-sm font-medium text-ink-1">{t('network.links.title', { count: links.length })}</h3>
          <p className="text-xs text-muted">{t('network.links.hint')}</p>
          <ul className="mt-1 space-y-1 text-xs">
            {links.map((l, i) => (
              <li key={l.id} className="flex items-center justify-between gap-2">
                <span className="truncate text-ink-1">{joinName(l, i, check?.labels, t)}</span>
                {canEdit ? (
                  <button type="button" disabled={busy === `link:${l.id}`} className="shrink-0 text-muted underline" onClick={() => void removeLink(l.id)}>
                    {t('network.links.remove')}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

type T = (k: string, p?: Record<string, string | number>) => string;

/** Sentences name a pipe or valve by what the data calls it. With no label, the sentence says "this pipe" and Show on map does the rest. */
function describe(f: Finding, t: T, labels: Labels): string {
  const pipe = (id: string) => (labels.pipes[id] ? t('network.name.pipe', { label: labels.pipes[id] as string }) : t('network.name.pipeThis'));
  const otherPipe = (id: string) => (labels.pipes[id] ? t('network.name.pipeLower', { label: labels.pipes[id] as string }) : t('network.name.pipeOther'));
  const valve = (id: string) => (labels.valves[id] ? t('network.name.valve', { label: labels.valves[id] as string }) : t('network.name.valveThis'));
  switch (f.kind) {
    case 'nearMiss':
      return t('network.finding.nearMiss', { pipe: pipe(f.pipeId), distance: f.distance.toFixed(1), other: otherPipe(f.otherPipeId) });
    case 'looseEnd':
      return t('network.finding.looseEnd', { pipe: pipe(f.pipeId) });
    case 'floatingValve':
      return f.distance !== null && f.nearestPipeId
        ? t('network.finding.floatingValveNear', { valve: valve(f.valveId), distance: f.distance.toFixed(1), pipe: otherPipe(f.nearestPipeId) })
        : t('network.finding.floatingValve', { valve: valve(f.valveId) });
    case 'island':
      return t('network.finding.island', { count: f.pipeIds.length, length: Math.round(f.length).toLocaleString() });
    case 'ambiguousValve':
      return t('network.finding.ambiguousValve', { valve: valve(f.valveId) });
    case 'staleLink':
      return f.reason === 'pipeGone' ? t('network.finding.staleGone', { pipe: otherPipe(f.pipeId) }) : t('network.finding.staleMoved', { pipe: otherPipe(f.pipeId) });
    case 'touchingNotJoined':
      return t('network.finding.touching', { pipe: pipe(f.pipeId), other: otherPipe(f.otherPipeId) });
    case 'ignoredPipe':
      return t('network.finding.ignoredPipe', { pipe: pipe(f.pipeId) });
    case 'customerNoPipe':
      return t('network.finding.customerNoPipe');
  }
}

function joinName(l: StoredLinkView, index: number, labels: Labels | undefined, t: T): string {
  const a = labels?.pipes[l.from.pipeId];
  const b = labels?.pipes[l.to.pipeId];
  return a && b ? t('network.links.between', { a, b }) : t('network.links.unnamed', { n: index + 1 });
}

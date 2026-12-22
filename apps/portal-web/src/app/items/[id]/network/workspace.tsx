// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';
import { nextValveNumbers } from '@/lib/network-valve-numbers';
import { previewExtent } from '@/lib/preview-extent';
import { fetchLayerExtent, layerExtentUrl } from '@/lib/layer-extent-url';
import { resolvePipesExtent } from '@/lib/network-initial-fit';
import { NetworkSetup } from './editor';
import { useSubLayers } from './layer-picker';
import { NetworkMap } from './network-map';
import type { MapState } from './network-map';
import { CheckerPanel } from './checker-panel';
import { TracePanel } from './trace-panel';
import { errorText } from './types';
import type { CheckResponse, NetworkSettings, Spot, TraceKind, TraceResponse } from './types';

interface Props {
  itemId: string;
  initial: Partial<NetworkSettings> | null;
  updatedAt: string;
  canEdit: boolean;
}

function isSetUp(d: Partial<NetworkSettings> | null): d is NetworkSettings {
  return Boolean(d && d.kind && d.pipes && d.pipes.itemId && d.pipes.layerKey);
}

/** The Network page: set it up once, then trace and check on a map. */
export function NetworkWorkspace({ itemId, initial, updatedAt, canEdit }: Props) {
  const t = useT();
  const [data, setData] = useState<Partial<NetworkSettings> | null>(initial);
  const [editing, setEditing] = useState(!isSetUp(initial));
  // Bumped whenever something the answers depend on changes (settings, joins).
  const [version, setVersion] = useState(updatedAt);

  const [kind, setKind] = useState<TraceKind>('isolate');
  const [at, setAt] = useState<{ point: Spot } | { pipeId: string; position: number } | null>(null);
  const [broken, setBroken] = useState<string[]>([]);
  // Each valve's number for the crew, steady for as long as the same spot and kind are worked.
  const [numbers, setNumbers] = useState<Record<string, number>>({});
  // Set by a new click or kind: the numbers start again when the new answer arrives, so the old list keeps its own until then.
  const restartNumbers = useRef(false);
  const [result, setResult] = useState<TraceResponse | null>(null);
  const [tracing, setTracing] = useState(false);
  const [traceError, setTraceError] = useState<string | null>(null);

  const [check, setCheck] = useState<CheckResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [focus, setFocus] = useState<Spot | null>(null);

  const setUp = isSetUp(data) ? data : null;
  const subs = useSubLayers(setUp?.pipes.itemId);
  const storedBbox = useMemo(() => {
    const layer = subs?.find((s) => s.id === setUp?.pipes.layerKey);
    return previewExtent([layer?.bbox ?? null]);
  }, [subs, setUp?.pipes.layerKey]);
  // Most data layers have no stored extent, so once the layers are known ask the server where the pipes are.
  const pipesItemId = setUp?.pipes.itemId;
  const pipesLayerKey = setUp?.pipes.layerKey;
  const [askedBbox, setAskedBbox] = useState<{ key: string; bbox: [number, number, number, number] | null } | null>(null);
  useEffect(() => {
    if (!pipesItemId || !pipesLayerKey || subs === null) return;
    const key = `${pipesItemId}/${pipesLayerKey}`;
    let cancelled = false;
    void resolvePipesExtent(storedBbox, async () => {
      const url = layerExtentUrl({ kind: 'data-layer', itemId: pipesItemId, layerKey: pipesLayerKey });
      return url ? fetchLayerExtent(url) : null;
    }).then((bbox) => {
      if (!cancelled) setAskedBbox({ key, bbox: bbox as [number, number, number, number] | null });
    });
    return () => {
      cancelled = true;
    };
  }, [pipesItemId, pipesLayerKey, subs, storedBbox]);
  const bbox = storedBbox ?? (askedBbox && askedBbox.key === `${pipesItemId}/${pipesLayerKey}` ? askedBbox.bbox : null);

  // Only the newest request may change the screen: a slow answer to an earlier click is dropped.
  const traceSeq = useRef(0);
  const traceAbort = useRef<AbortController | null>(null);

  const runTrace = useCallback(
    async (nextKind: TraceKind, nextAt: NonNullable<typeof at>, nextBroken: string[]) => {
      const seq = (traceSeq.current += 1);
      traceAbort.current?.abort();
      const abort = new AbortController();
      traceAbort.current = abort;
      setTracing(true);
      setTraceError(null);
      try {
        // A 503 means the server is building this network for someone. Wait a moment and ask again.
        for (let attempt = 0; ; attempt += 1) {
          const res = await fetch(`/api/portal/networks/${itemId}/trace`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: nextKind, at: nextAt, ...(nextBroken.length ? { brokenValves: nextBroken } : {}) }),
            signal: abort.signal,
          });
          if (seq !== traceSeq.current) return;
          if (res.status === 503 && attempt < 6) {
            await new Promise((r) => setTimeout(r, 1500));
            if (seq !== traceSeq.current) return;
            continue;
          }
          if (!res.ok) {
            setResult(null);
            setTraceError(res.status === 503 ? t('network.trace.busy') : await errorText(res, t('network.trace.failed')));
            return;
          }
          const out = (await res.json()) as TraceResponse;
          if (seq !== traceSeq.current) return;
          setResult(out);
          const fresh = restartNumbers.current;
          restartNumbers.current = false;
          setNumbers((prev) => nextValveNumbers(fresh ? {} : prev, out));
          // Re-running from the same spot after this uses the pipe and place the click found.
          setAt({ pipeId: out.start.pipeId, position: out.start.position });
          return;
        }
      } catch {
        if (seq === traceSeq.current) setTraceError(t('network.trace.failed'));
      } finally {
        if (seq === traceSeq.current) setTracing(false);
      }
    },
    [itemId, t],
  );

  /** The customer list is short on screen; a download asks the server for all of it (up to 50,000). */
  const fetchAllCustomers = useCallback(async (): Promise<TraceResponse['customers'] | null> => {
    if (!at) return null;
    try {
      const res = await fetch(`/api/portal/networks/${itemId}/trace`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, at, ...(broken.length ? { brokenValves: broken } : {}), customerListCap: 50000 }),
      });
      if (!res.ok) return null;
      return ((await res.json()) as TraceResponse).customers ?? null;
    } catch {
      return null;
    }
  }, [itemId, kind, at, broken]);

  const loadCheck = useCallback(async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await fetch(`/api/portal/networks/${itemId}/check`);
      if (!res.ok) {
        setCheck(null);
        setCheckError(await errorText(res, t('network.check.failed')));
        return;
      }
      setCheck((await res.json()) as CheckResponse);
    } catch {
      setCheckError(t('network.check.failed'));
    } finally {
      setChecking(false);
    }
  }, [itemId, t]);

  const pipesKey = setUp ? `${setUp.pipes.itemId}/${setUp.pipes.layerKey}/${version}` : '';
  useEffect(() => {
    if (pipesKey) void loadCheck();
  }, [pipesKey, loadCheck]);

  const mapState: MapState = useMemo(
    () => ({
      highlight: (result?.highlight as GeoJSON.FeatureCollection | undefined) ?? null,
      toClose: result?.valvesToClose ?? [],
      numbers,
      alreadyClosed: result?.alreadyClosed ?? [],
      start: result?.start ?? null,
      focus,
    }),
    [result, focus, numbers],
  );

  function changed(next: Partial<NetworkSettings>) {
    setData(next);
    setVersion(String(Date.now()));
    setResult(null);
    setAt(null);
    setBroken([]);
    setNumbers({});
  }

  return (
    <div className="space-y-4">
      {editing || !setUp ? (
        <NetworkSetup
          itemId={itemId}
          initial={data}
          canEdit={canEdit}
          onSaved={(d) => {
            changed(d);
            setEditing(false);
          }}
        />
      ) : (
        <div className="flex items-center justify-between rounded-md border border-border bg-surface px-3 py-2 text-sm">
          <span className="text-ink-1">{setUp.kind === 'water' ? t('network.setup.kindWater') : t('network.setup.kindGravity')}</span>
          {canEdit ? (
            <button type="button" className="text-accent underline" onClick={() => setEditing(true)}>
              {t('network.setup.change')}
            </button>
          ) : null}
        </div>
      )}

      {setUp && !editing ? (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="relative">
            <NetworkMap
              pipes={setUp.pipes}
              valves={setUp.valves}
              structures={setUp.structures}
              bbox={bbox}
              state={mapState}
              version={version}
              onPick={(spot) => {
                setFocus(null);
                const nextAt = { point: spot };
                setAt(nextAt);
                setBroken([]);
                restartNumbers.current = true;
                void runTrace(kind, nextAt, []);
              }}
            />
            {tracing ? (
              <div className="absolute left-3 top-3 flex items-center gap-2 rounded bg-surface/90 px-2 py-1 text-xs">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t('network.trace.running')}
              </div>
            ) : null}
          </div>
          <div className="space-y-4">
            <TracePanel
              water={setUp.kind === 'water'}
              kind={kind}
              onKind={(k) => {
                setKind(k);
                restartNumbers.current = true;
                if (at) void runTrace(k, at, broken);
              }}
              result={result}
              error={traceError}
              hasSpot={Boolean(at)}
              broken={broken}
              numbers={numbers}
              onToggleBroken={(id) => {
                const next = broken.includes(id) ? broken.filter((b) => b !== id) : [...broken, id];
                setBroken(next);
                if (at) void runTrace(kind, at, next);
              }}
              onShow={setFocus}
              onFetchAllCustomers={fetchAllCustomers}
            />
            {setUp.kind === 'water' ? (
              <section className="space-y-1 rounded-md border border-border bg-surface p-3 text-sm">
                <h2 className="text-base font-semibold text-ink-1">{t('network.export.title')}</h2>
                <p className="text-muted">{t('network.export.hint')}</p>
                <a
                  className="inline-block text-accent underline"
                  href={`/api/portal/networks/${itemId}/export/epanet`}
                  download
                >
                  {t('network.export.button')}
                </a>
              </section>
            ) : null}
            <CheckerPanel
              itemId={itemId}
              check={check}
              loading={checking}
              error={checkError}
              links={setUp.links ?? []}
              canEdit={canEdit}
              onFocus={setFocus}
              onChanged={(links) => {
                changed({ ...setUp, links });
                void loadCheck();
              }}
              onDismissed={() => void loadCheck()}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

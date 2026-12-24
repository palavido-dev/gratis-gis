// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Check, Loader2, RotateCcw, Undo2 } from 'lucide-react';

import {
  DEFAULT_MAX_RECORDS,
  DIRECT_RECORDS,
  runIsActive,
  runProgress,
  KIND_LABEL,
  KIND_ORDER,
  changeSummary,
  editedAfterChip,
  filterBody,
  fromLocalInput,
  periodAround,
  MAX_AREA_CORNERS,
  areaFromCorners,
  chosenCounts,
  leftAloneLines,
  planLines,
  periodZoneLabel,
  quickPeriods,
  representativePoint,
  reviewSelection,
  shortId,
  toLocalInput,
  type Change,
  type Person,
  type RestoreKind,
  type RunRow,
  type RunView,
  type SearchFilters,
  type Session,
  type Summary,
} from '@/lib/restore-flow';
import { useFormat } from '@/lib/i18n/format';
import { profileUnitSystem } from '@/lib/profile-units';
import type { MeasureSystem } from '@gratis-gis/shared-types';
import { CompareDialog } from './compare-dialog';
import { KindGlyph } from './kind-glyph';
import { RestoreMap } from './restore-map';

type Bbox = [number, number, number, number];
type Step = 'when' | 'find' | 'decide' | 'review' | 'done';

export interface RestoreLayer {
  id: string;
  label: string;
  /** The layer's fields, for the Field filter. */
  fields?: Array<{ name: string; label: string }>;
}

interface Props {
  itemId: string;
  itemTitle: string;
  layers: RestoreLayer[];
  initialLayerId: string;
  maxRecords?: number;
  /** Up to this many records are restored while the person waits; more run in the background. */
  directRecords?: number;
  /** A restore to open on the Done screen, from the address (survives a reload). */
  initialRunId?: string | null;
}

/** A restore of this layer, as the list of earlier restores shows it. */
type EarlierRun = RunView & { by: { id: string; name: string }; mine: boolean };

/** An answer from the server that said no, with its status. A lost connection is a plain Error. */
class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** True only when the server itself refused the request, so it certainly did nothing. */
const serverRefused = (e: unknown) =>
  e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One call to the restore API: JSON in, JSON out, and the server's own plain message on failure. */
async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    ...(body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const m = (parsed as { message?: unknown } | null)?.message;
    const msg = Array.isArray(m) ? m.join(' ') : typeof m === 'string' ? m : null;
    throw new ApiError(msg ?? `Something went wrong (${res.status}).`, res.status);
  }
  return parsed as T;
}

const btn =
  'inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 py-1.5 text-sm text-ink-1 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50';
const btnPrimary =
  'inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50';
const input =
  'rounded-md border border-border bg-surface-0 px-2 py-1 text-sm text-ink-0 focus:outline-none focus:ring-1 focus:ring-accent';

const STEPS: Array<{ key: Step; label: string }> = [
  { key: 'when', label: 'When' },
  { key: 'find', label: 'Find' },
  { key: 'decide', label: 'Decide' },
  { key: 'review', label: 'Review' },
];

export function RestoreFlow({
  itemId,
  itemTitle,
  layers,
  initialLayerId,
  maxRecords,
  directRecords,
  initialRunId,
}: Props) {
  const max = maxRecords ?? DEFAULT_MAX_RECORDS;
  const direct = directRecords ?? DIRECT_RECORDS;
  const fmt = useFormat();
  // Units and time zone are the browser's, so they are read after the first paint.
  const [system, setSystem] = useState<MeasureSystem>('metric');
  const [zone, setZone] = useState('');
  useEffect(() => {
    setSystem(profileUnitSystem(fmt.locale));
  }, [fmt.locale]);
  const [step, setStep] = useState<Step>(initialRunId ? 'done' : 'when');
  const [layerId, setLayerId] = useState(initialLayerId);
  const base = `/api/portal/items/${itemId}/layers/${encodeURIComponent(layerId)}`;
  const api = `${base}/restore`;
  const layerLabel = layers.find((l) => l.id === layerId)?.label ?? layerId;
  const layerFields = layers.find((l) => l.id === layerId)?.fields ?? [];

  // When
  const now = useMemo(() => new Date(), []);
  const [fromStr, setFromStr] = useState(() => toLocalInput(new Date(now.getTime() - 3_600_000)));
  const [toStr, setToStr] = useState(() => toLocalInput(now));
  // The zone is named for the period's own dates, not for today.
  useEffect(() => {
    setZone(periodZoneLabel(fromLocalInput(fromStr), fromLocalInput(toStr), fmt.locale));
  }, [fromStr, toStr, fmt.locale]);
  const [editor, setEditor] = useState<Person | null>(null);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [sessionsBusy, setSessionsBusy] = useState(false);
  const [sessionsErr, setSessionsErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

  // Find
  const [search, setSearch] = useState<{ id: string; candidates: number } | null>(null);
  const [baseSummary, setBaseSummary] = useState<Summary | null>(null);
  const [filters, setFilters] = useState<SearchFilters>({});
  const [summary, setSummary] = useState<Summary | null>(null);
  const [rows, setRows] = useState<Change[]>([]);
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [rowsBusy, setRowsBusy] = useState(false);
  const [findErr, setFindErr] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Map<string, Change>>(new Map());
  const [focus, setFocus] = useState<{ point: [number, number]; at: number } | null>(null);
  const [fit, setFit] = useState<Bbox | null>(null);
  const view = useRef<Bbox | null>(null);
  const [selectAllBusy, setSelectAllBusy] = useState(false);
  const generation = useRef(0);

  // Decide and review
  const [mode, setMode] = useState<'fields' | 'whole'>('fields');
  const [removeAdded, setRemoveAdded] = useState(false);
  const [includeEditedAfter, setIncludeEditedAfter] = useState(false);
  const [typed, setTyped] = useState('');
  const [applying, setApplying] = useState(false);
  const [applyErr, setApplyErr] = useState<string | null>(null);

  // Done
  const [run, setRun] = useState<RunView | null>(null);
  const [runRows, setRunRows] = useState<RunRow[]>([]);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [undoErr, setUndoErr] = useState<string | null>(null);
  // One press only: state is read after the click, a ref is read at once.
  const applyingRef = useRef(false);
  const undoingRef = useRef(false);
  const [checking, setChecking] = useState(false);
  const [earlier, setEarlier] = useState<EarlierRun[] | null>(null);
  const [openingRun, setOpeningRun] = useState<string | null>(null);
  const [openErr, setOpenErr] = useState<string | null>(null);
  const [comparing, setComparing] = useState<Change | null>(null);
  const [drawing, setDrawing] = useState(false);
  const [corners, setCorners] = useState<Array<[number, number]>>([]);

  const chosenList = useMemo(() => [...chosen.values()], [chosen]);
  const review = useMemo(
    () =>
      reviewSelection(chosenList, {
        removeAdded,
        includeEditedAfter,
        mode,
        maxRecords: max,
        system,
      }),
    [chosenList, removeAdded, includeEditedAfter, mode, max, system],
  );
  const asked = useMemo(() => chosenCounts(chosenList), [chosenList]);
  const leftAloneList = useMemo(() => review.leftAlone.map((x) => x.change), [review.leftAlone]);

  // The layer's extent, to start the map there.
  useEffect(() => {
    let cancelled = false;
    setFit(null);
    void (async () => {
      try {
        const r = await call<{ bbox: Bbox | null }>('GET', `${base}/filtered-extent`);
        if (!cancelled && r.bbox && r.bbox.length === 4) setFit(r.bbox);
      } catch {
        /* the map then starts zoomed out */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [base]);

  const period = useCallback(() => {
    const from = fromLocalInput(fromStr);
    const to = fromLocalInput(toStr);
    if (!from || !to) return { error: 'Choose a start and an end.' as const };
    if (to.getTime() <= from.getTime())
      return { error: 'The end has to be after the start.' as const };
    return { from, to };
  }, [fromStr, toStr]);

  const applyPeriod = (from: Date, to: Date) => {
    setFromStr(toLocalInput(from));
    setToStr(toLocalInput(to));
    setSessions(null);
  };

  const loadSessions = async () => {
    const p = period();
    if ('error' in p) {
      setSessionsErr(p.error ?? null);
      return;
    }
    setSessionsBusy(true);
    setSessionsErr(null);
    try {
      const r = await call<{ sessions: Session[] }>('POST', `${api}/sessions`, {
        from: p.from.toISOString(),
        to: p.to.toISOString(),
      });
      setSessions(r.sessions);
    } catch (e) {
      setSessionsErr(e instanceof Error ? e.message : 'Could not load the busy times.');
    } finally {
      setSessionsBusy(false);
    }
  };

  const loadSummary = useCallback(
    async (sid: string, f: SearchFilters) =>
      call<Summary>('POST', `${api}/searches/${sid}/summary`, filterBody(f)),
    [api],
  );

  const loadRows = useCallback(
    async (sid: string, f: SearchFilters, after: string | null, gen: number) => {
      setRowsBusy(true);
      try {
        const r = await call<{ items: Change[]; nextAfter: string | null }>(
          'POST',
          `${api}/searches/${sid}/changes`,
          { ...filterBody(f), limit: 100, ...(after ? { after } : {}) },
        );
        if (gen !== generation.current) return;
        setRows((prev) => (after ? [...prev, ...r.items] : r.items));
        setNextAfter(r.nextAfter);
      } catch (e) {
        if (gen === generation.current)
          setFindErr(e instanceof Error ? e.message : 'Could not load the list.');
      } finally {
        if (gen === generation.current) setRowsBusy(false);
      }
    },
    [api],
  );

  // A new search or new filters: counts and the first page again.
  useEffect(() => {
    if (!search) return;
    const gen = ++generation.current;
    setFindErr(null);
    setRows([]);
    setNextAfter(null);
    void (async () => {
      try {
        const s = await loadSummary(search.id, filters);
        if (gen !== generation.current) return;
        setSummary(s);
      } catch (e) {
        if (gen === generation.current)
          setFindErr(e instanceof Error ? e.message : 'Could not count the records.');
      }
    })();
    void loadRows(search.id, filters, null, gen);
  }, [search, filters, loadSummary, loadRows]);

  const startSearch = async () => {
    const p = period();
    if ('error' in p) {
      setCreateErr(p.error ?? null);
      return;
    }
    setCreating(true);
    setCreateErr(null);
    try {
      if (search) void call('DELETE', `${api}/searches/${search.id}`).catch(() => undefined);
      const made = await call<{ id: string; candidates: number }>('POST', `${api}/searches`, {
        from: p.from.toISOString(),
        to: p.to.toISOString(),
        ...(editor ? { editor: editor.id } : {}),
      });
      const first = await loadSummary(made.id, {});
      setBaseSummary(first);
      setSummary(first);
      setFilters({});
      setChosen(new Map());
      setSearch({ id: made.id, candidates: made.candidates });
      setStep('find');
    } catch (e) {
      setCreateErr(e instanceof Error ? e.message : 'Could not look at that period.');
    } finally {
      setCreating(false);
    }
  };

  const toggleKind = (k: RestoreKind) =>
    setFilters((f) => {
      const set = new Set(f.kinds ?? []);
      if (set.has(k)) set.delete(k);
      else set.add(k);
      const kinds = KIND_ORDER.filter((x) => set.has(x));
      const { kinds: _drop, ...rest } = f;
      void _drop;
      return kinds.length > 0 ? { ...rest, kinds } : rest;
    });

  const setFilter = (patch: Partial<SearchFilters>, remove: Array<keyof SearchFilters> = []) =>
    setFilters((f) => {
      const next: SearchFilters = { ...f, ...patch };
      for (const k of remove) delete next[k];
      return next;
    });

  const toggleRow = (c: Change) =>
    setChosen((prev) => {
      const next = new Map(prev);
      if (next.has(c.id)) next.delete(c.id);
      else if (next.size < max) next.set(c.id, c);
      return next;
    });

  const selectAllShown = async () => {
    if (!search || !summary || summary.total > max) return;
    setSelectAllBusy(true);
    setFindErr(null);
    // If the filters change while this pages, the list it is building is the
    // old one: stop, and choose nothing from it.
    const gen = generation.current;
    try {
      let all = rows;
      let after = nextAfter;
      while (after) {
        const r = await call<{ items: Change[]; nextAfter: string | null }>(
          'POST',
          `${api}/searches/${search.id}/changes`,
          { ...filterBody(filters), limit: 100, after },
        );
        if (gen !== generation.current) return;
        all = [...all, ...r.items];
        after = r.nextAfter;
      }
      if (gen !== generation.current) return;
      setChosen((prev) => {
        const next = new Map(prev);
        for (const c of all) if (next.size < max || next.has(c.id)) next.set(c.id, c);
        return next;
      });
      setRows(all);
      setNextAfter(null);
    } catch (e) {
      setFindErr(e instanceof Error ? e.message : 'Could not select them.');
    } finally {
      setSelectAllBusy(false);
    }
  };

  const flyTo = (c: Change) => {
    const p = representativePoint(c.location) ?? representativePoint(c.previousLocation);
    if (p) setFocus({ point: p, at: Date.now() });
  };

  /** Keep the run in the address, so a reload opens the same Done screen. */
  const setRunInUrl = (id: string | null) => {
    const u = new URL(window.location.href);
    if (id) {
      u.searchParams.set('run', id);
      u.searchParams.set('layer', layerId);
    } else u.searchParams.delete('run');
    window.history.replaceState(null, '', u);
  };

  const loadRunRows = async (id: string) => {
    try {
      const rr = await call<{ items: RunRow[] }>(
        'GET',
        `${api}/runs/${id}/rows?onlySkipped=true&limit=200`,
      );
      setRunRows(rr.items);
    } catch {
      setRunRows([]);
    }
  };

  /** Show a run on the Done screen, with the records it left alone. */
  const showRun = async (r: RunView) => {
    setRun(r);
    setConfirmUndo(false);
    setUndoErr(null);
    setRunInUrl(r.id);
    await loadRunRows(r.id);
    setStep('done');
  };

  // A restore or undo that runs in the background is looked at every few seconds
  // until it ends. The person may leave; it carries on without the page.
  const runActive = run ? runIsActive(run) : false;
  useEffect(() => {
    if (step !== 'done' || !run || !runActive) return;
    const id = run.id;
    let live = true;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const r = await call<{ run: RunView }>('GET', `${api}/runs/${id}`);
          if (!live) return;
          setRun(r.run);
          if (!runIsActive(r.run)) await loadRunRows(id);
        } catch {
          // The next look tries again.
        }
      })();
    }, 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [step, run?.id, runActive]);

  const doStop = async () => {
    if (!run || undoingRef.current) return;
    undoingRef.current = true;
    setUndoing(true);
    setUndoErr(null);
    try {
      const r = await call<{ run: RunView }>('POST', `${api}/runs/${run.id}/cancel`);
      setRun(r.run);
      await loadRunRows(run.id);
    } catch (e) {
      setUndoErr(e instanceof Error ? e.message : 'Could not stop it.');
    } finally {
      undoingRef.current = false;
      setUndoing(false);
    }
  };

  const openRun = async (id: string, askUndo = false) => {
    setOpeningRun(id);
    try {
      const r = await call<{ run: RunView }>('GET', `${api}/runs/${id}`);
      await showRun(r.run);
      if (askUndo) setConfirmUndo(true);
    } catch (e) {
      setOpenErr(e instanceof Error ? e.message : 'Could not open that restore.');
      setStep('when');
    } finally {
      setOpeningRun(null);
    }
  };

  // A reload on Done opens the same restore again.
  useEffect(() => {
    if (initialRunId) void openRun(initialRunId);
    // Once, on arrival.
  }, []);

  // The restores already run on this layer, shown on the first screen.
  useEffect(() => {
    if (step !== 'when') return;
    let live = true;
    call<{ items: EarlierRun[] }>('GET', `${api}/runs?limit=10`)
      .then((r) => live && setEarlier(r.items))
      .catch(() => live && setEarlier([]));
    return () => {
      live = false;
    };
  }, [step, layerId]);

  const doApply = async () => {
    if (!search || applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    setApplyErr(null);
    try {
      const r = await call<{ run: RunView }>('POST', `${api}/searches/${search.id}/apply`, {
        entities: review.acted.map((c) => c.id),
        mode,
        removeAdded,
        includeEditedAfter,
      });
      await showRun(r.run);
    } catch (e) {
      if (serverRefused(e)) {
        setApplyErr(`${(e as Error).message} Nothing was changed.`);
        return;
      }
      // A lost answer is not a restore that did not run: the server may be
      // working still. Look again for about 30 seconds.
      setChecking(true);
      try {
        let found: RunView | undefined;
        for (let i = 0; i < 10 && !(found && found.status !== 'applying'); i += 1) {
          if (i > 0) await sleep(3000);
          try {
            const r = await call<{ items: RunView[] }>(
              'GET',
              `${api}/runs?searchId=${search.id}&limit=1`,
            );
            found = r.items[0] ?? found;
          } catch {
            // try again
          }
        }
        if (found) {
          await showRun(found);
          return;
        }
        setApplyErr(
          'The answer was lost and we could not confirm whether the restore ran. Do not assume it did not. Look under "Earlier restores" on the first screen before trying again.',
        );
      } finally {
        setChecking(false);
      }
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  };

  const doUndo = async () => {
    if (!run || undoingRef.current) return;
    undoingRef.current = true;
    setUndoing(true);
    setUndoErr(null);
    try {
      const r = await call<{ run: RunView }>('POST', `${api}/runs/${run.id}/undo`);
      setRun(r.run);
      setConfirmUndo(false);
    } catch (e) {
      if (serverRefused(e)) {
        // Another undo may be running (409) or the run is gone; show what is true now.
        try {
          const r = await call<{ run: RunView }>('GET', `${api}/runs/${run.id}`);
          setRun(r.run);
        } catch {
          // keep what is shown
        }
        setUndoErr((e as Error).message);
        return;
      }
      // The answer was lost; the undo may have run or be running. Look again for about 30 seconds.
      setChecking(true);
      try {
        for (let i = 0; i < 10; i += 1) {
          if (i > 0) await sleep(3000);
          try {
            const r = await call<{ run: RunView }>('GET', `${api}/runs/${run.id}`);
            if (r.run.status !== 'undoing' || r.run.background) {
              setRun(r.run);
              setConfirmUndo(false);
              if (r.run.status === 'undone') return;
              break;
            }
          } catch {
            // try again
          }
        }
        setUndoErr(
          'The answer was lost and we could not confirm that the undo finished. Reload this page in a minute to see where it stands.',
        );
      } finally {
        setChecking(false);
      }
    } finally {
      undoingRef.current = false;
      setUndoing(false);
    }
  };

  const restart = () => {
    setRunInUrl(null);
    setStep('when');
    setSearch(null);
    setChosen(new Map());
    setRun(null);
    setRunRows([]);
    setTyped('');
    setSummary(null);
    setBaseSummary(null);
  };

  const stepIndex = STEPS.findIndex((s) => s.key === step);
  const typedOk = !review.needsTypedCount || typed.trim() === String(review.count);
  const noChosen = chosen.size === 0;

  return (
    <div className="mx-auto w-full max-w-6xl px-6 py-8">
      <header className="mb-5">
        <p className="text-sm text-muted">
          <Link href={`/items/${itemId}`} className="hover:underline">
            {itemTitle}
          </Link>
          {' › '}Restore to a time
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">
          Restore {layerLabel} to an earlier time
        </h1>
        {step !== 'done' ? (
          <ol className="mt-3 flex flex-wrap gap-2 text-xs" aria-label="Steps">
            {STEPS.map((s, i) => (
              <li
                key={s.key}
                aria-current={i === stepIndex ? 'step' : undefined}
                className={`rounded-full border px-2.5 py-0.5 ${
                  i === stepIndex
                    ? 'border-accent bg-accent text-accent-foreground'
                    : i < stepIndex
                      ? 'border-border bg-surface-2 text-ink-1'
                      : 'border-border text-muted'
                }`}
              >
                {i + 1}. {s.label}
              </li>
            ))}
          </ol>
        ) : null}
      </header>

      {step === 'when' ? (
        <section className="max-w-3xl space-y-5">
          <p className="text-sm text-muted">
            Pick the period of the mistake. You will see what changed in it, choose what to put
            back, and can undo the restore afterwards. Records keep their ids, so nothing is
            duplicated.
          </p>
          {layers.length > 1 ? (
            <label className="block text-sm">
              <span className="mb-1 block font-medium text-ink-0">Layer</span>
              <select
                className={input}
                value={layerId}
                onChange={(e) => {
                  setLayerId(e.target.value);
                  setSessions(null);
                }}
              >
                {layers.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div>
            <p className="mb-1 text-sm font-medium text-ink-0">Quick choices</p>
            <div className="flex flex-wrap gap-2">
              {quickPeriods(new Date()).map((q) => (
                <button
                  key={q.key}
                  type="button"
                  className={btn}
                  onClick={() => applyPeriod(q.from, q.to)}
                >
                  {q.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-4">
            <label className="text-sm">
              <span className="mb-1 block font-medium text-ink-0">From</span>
              <input
                type="datetime-local"
                className={input}
                value={fromStr}
                onChange={(e) => {
                  setFromStr(e.target.value);
                  setSessions(null);
                }}
              />
            </label>
            <label className="text-sm">
              <span className="mb-1 block font-medium text-ink-0">To</span>
              <input
                type="datetime-local"
                className={input}
                value={toStr}
                onChange={(e) => {
                  setToStr(e.target.value);
                  setSessions(null);
                }}
              />
            </label>
            <button
              type="button"
              className={btn}
              onClick={() => void loadSessions()}
              disabled={sessionsBusy}
            >
              {sessionsBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              Show busy times
            </button>
          </div>

          {zone ? <p className="text-xs text-muted">{zone}</p> : null}
          {sessionsErr ? <p className="text-sm text-danger">{sessionsErr}</p> : null}
          {sessions ? (
            sessions.length === 0 ? (
              <p className="text-sm text-muted">Nobody edited this layer in that period.</p>
            ) : (
              <div>
                <p className="mb-1 text-sm font-medium text-ink-0">Busy times in this period</p>
                <p className="mb-2 text-xs text-muted">
                  One person&apos;s edits close together count as one stretch. Click one to use it.
                </p>
                <ul className="divide-y divide-border rounded-md border border-border bg-surface-0">
                  {sessions.slice(0, 12).map((s, i) => (
                    <li key={`${s.editor.id}-${s.from}-${i}`}>
                      <button
                        type="button"
                        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-surface-2"
                        onClick={() => {
                          const p = periodAround(s);
                          applyPeriod(p.from, p.to);
                          setEditor(s.editor);
                        }}
                      >
                        <span>
                          <span className="font-medium">{s.editor.name}</span>{' '}
                          <span className="text-muted">
                            {fmt.dateTime(s.from)} to {fmt.dateTime(s.to)}
                          </span>
                        </span>
                        <span className="text-xs text-muted">
                          {s.records.toLocaleString()} {s.records === 1 ? 'record' : 'records'}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )
          ) : null}

          {editor ? (
            <p className="flex items-center gap-2 text-sm">
              Only edits by <strong>{editor.name}</strong>.
              <button
                type="button"
                className="text-accent hover:underline"
                onClick={() => setEditor(null)}
              >
                Clear
              </button>
            </p>
          ) : null}

          {createErr ? (
            <p role="alert" className="flex items-start gap-2 text-sm text-danger">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              {createErr}
            </p>
          ) : null}
          <div>
            <button
              type="button"
              className={btnPrimary}
              onClick={() => void startSearch()}
              disabled={creating}
            >
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Find the changed records
            </button>
          </div>

          {openErr ? (
            <p role="alert" className="text-sm text-danger">
              {openErr}
            </p>
          ) : null}
          {earlier && earlier.length > 0 ? (
            <div>
              <h2 className="mb-1 text-sm font-medium text-ink-0">Earlier restores</h2>
              <p className="mb-2 text-xs text-muted">
                Restores already run on this layer. Open one to see what it did, or to undo it.
              </p>
              <ul className="divide-y divide-border rounded-md border border-border bg-surface-0 text-sm">
                {earlier.map((r) => {
                  const done = (r.counts.restored ?? 0) + (r.counts.partly ?? 0);
                  const canUndo = r.status === 'applied' || r.status === 'partial';
                  return (
                    <li
                      key={r.id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
                    >
                      <span className="min-w-0 flex-1">
                        <strong>{r.mine ? 'You' : r.by.name}</strong> restored{' '}
                        {done.toLocaleString()} {done === 1 ? 'record' : 'records'} on{' '}
                        {new Date(r.createdAt).toLocaleString(fmt.locale, {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                        {r.status === 'undone'
                          ? ` (undone${r.undoneBy ? ` by ${r.undoneBy.name}` : ''})`
                          : ''}
                        {r.status === 'undoing' ? ' (being undone)' : ''}
                        {r.status === 'partial' ? ' (stopped part of the way)' : ''}
                        {r.status === 'queued' ? ' (waiting to start in the background)' : ''}
                        {r.status === 'applying' && r.background
                          ? ' (running in the background)'
                          : ''}
                        {r.status === 'cancelled' ? ' (stopped before it started)' : ''}
                      </span>
                      {
                        <span className="flex gap-2">
                          <button
                            type="button"
                            className={btn}
                            disabled={openingRun !== null}
                            onClick={() => void openRun(r.id)}
                          >
                            {openingRun === r.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : null}
                            Open
                          </button>
                          {canUndo ? (
                            <button
                              type="button"
                              className={btn}
                              disabled={openingRun !== null}
                              onClick={() => void openRun(r.id, true)}
                            >
                              <Undo2 className="h-3.5 w-3.5" />
                              Undo
                            </button>
                          ) : null}
                        </span>
                      }
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}

      {step === 'find' && search ? (
        <section>
          <p className="mb-3 text-sm text-muted">
            {(baseSummary?.total ?? search.candidates).toLocaleString()} records changed in this
            period. None are chosen yet. Narrow down, then choose.
          </p>

          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            {KIND_ORDER.filter((k) => (baseSummary?.byKind[k] ?? 0) > 0).map((k) => {
              const on = filters.kinds?.includes(k) ?? false;
              return (
                <button
                  key={k}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleKind(k)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs ${
                    on
                      ? 'border-ink-0 bg-surface-2 font-medium'
                      : 'border-border bg-surface-0 hover:bg-surface-2'
                  }`}
                >
                  <KindGlyph kind={k} />
                  {(baseSummary?.byKind[k] ?? 0).toLocaleString()} {KIND_LABEL[k].toLowerCase()}
                </button>
              );
            })}
            {baseSummary && baseSummary.byEditor.length > 1 ? (
              <label className="inline-flex items-center gap-1 text-xs">
                <span className="text-muted">Person</span>
                <select
                  className={input}
                  value={filters.editor ?? ''}
                  onChange={(e) =>
                    e.target.value
                      ? setFilter({ editor: e.target.value })
                      : setFilter({}, ['editor'])
                  }
                >
                  <option value="">Anyone</option>
                  {baseSummary.byEditor.map((p) => (
                    <option key={p.editor.id} value={p.editor.id}>
                      {p.editor.name} ({p.records.toLocaleString()})
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {layerFields.length > 0 ? (
              <label className="inline-flex items-center gap-1 text-xs">
                <span className="text-muted">Field</span>
                <select
                  className={`${input} max-w-[10rem]`}
                  value={filters.field ?? ''}
                  onChange={(e) =>
                    e.target.value ? setFilter({ field: e.target.value }) : setFilter({}, ['field'])
                  }
                >
                  <option value="">Any field</option>
                  {layerFields.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {baseSummary && baseSummary.withoutLocation > 0 ? (
              <label className="inline-flex items-center gap-1 text-xs">
                <input
                  type="checkbox"
                  checked={filters.includeNoLocation === true}
                  onChange={(e) =>
                    e.target.checked
                      ? setFilter({ includeNoLocation: true })
                      : setFilter({}, ['includeNoLocation'])
                  }
                />
                Include {baseSummary.withoutLocation.toLocaleString()} with no location
              </label>
            ) : null}
            <span className="ml-auto text-xs text-muted">
              Showing {(summary?.total ?? 0).toLocaleString()} of{' '}
              {(baseSummary?.total ?? search.candidates).toLocaleString()}
            </span>
          </div>

          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            {drawing ? (
              <>
                <span className="rounded-full border border-accent bg-accent/10 px-2.5 py-0.5">
                  Click the map to add corners ({corners.length} of {MAX_AREA_CORNERS})
                </span>
                <button
                  type="button"
                  className={btnPrimary}
                  disabled={corners.length < 3}
                  onClick={() => {
                    const area = areaFromCorners(corners);
                    if (area) {
                      setFilter({ area }, ['bbox']);
                      setFindErr(null);
                    } else {
                      setFindErr(
                        'That shape is too wide to draw in one go (it would cross the date line). Draw it in two parts.',
                      );
                    }
                    setDrawing(false);
                    setCorners([]);
                  }}
                >
                  Finish the area
                </button>
                <button
                  type="button"
                  className={btn}
                  disabled={corners.length === 0}
                  onClick={() => setCorners((c) => c.slice(0, -1))}
                >
                  Undo last corner
                </button>
                <button
                  type="button"
                  className={btn}
                  onClick={() => {
                    setDrawing(false);
                    setCorners([]);
                  }}
                >
                  Cancel
                </button>
              </>
            ) : filters.area || filters.bbox ? (
              <>
                <span className="rounded-full border border-border bg-surface-2 px-2.5 py-0.5">
                  Area: {filters.area ? 'drawn shape' : 'map view'}
                </span>
                <button
                  type="button"
                  className="text-accent hover:underline"
                  onClick={() => setFilter({}, ['bbox', 'area'])}
                >
                  Clear area
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={btn}
                  onClick={() => {
                    setCorners([]);
                    setDrawing(true);
                  }}
                >
                  Draw an area
                </button>
                <button
                  type="button"
                  className={btn}
                  onClick={() =>
                    view.current &&
                    setFilter({ bbox: view.current.map((n) => Number(n.toFixed(6))) as Bbox }, [
                      'area',
                    ])
                  }
                >
                  Use this map view as the area
                </button>
              </>
            )}
            <span className="text-muted">
              Click a row to find it on the map. Zoomed out, dots become counted groups.
            </span>
          </div>

          {findErr ? (
            <p role="alert" className="mb-2 flex items-start gap-2 text-sm text-danger">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              {findErr}
            </p>
          ) : null}

          <div className="grid gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
            <div className="min-w-0">
              <div className="max-h-[640px] overflow-auto rounded-md border border-border">
                <table className="w-full text-sm">
                  <thead className="bg-surface-2 text-left text-xs text-muted">
                    <tr>
                      <th className="w-8 px-2 py-1.5" />
                      <th className="px-2 py-1.5">Record</th>
                      <th className="px-2 py-1.5">Change</th>
                      <th className="min-w-[7rem] px-2 py-1.5">Who</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border bg-surface-0">
                    {rows.map((c) => {
                      const chip = editedAfterChip(c);
                      return (
                        <tr
                          key={c.id}
                          className="cursor-pointer hover:bg-surface-2"
                          onClick={() => flyTo(c)}
                        >
                          <td className="px-2 py-1.5" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              aria-label={`Choose record ${shortId(c.id)}`}
                              checked={chosen.has(c.id)}
                              disabled={!chosen.has(c.id) && chosen.size >= max}
                              onChange={() => toggleRow(c)}
                            />
                          </td>
                          <td className="px-2 py-1.5 text-xs">
                            {c.name ? (
                              <span className="block max-w-[12rem] truncate font-medium text-ink-0">
                                {c.name}
                              </span>
                            ) : null}
                            <button
                              type="button"
                              className="font-mono text-2xs text-muted underline decoration-dotted hover:text-accent"
                              aria-label={`Show ${c.name ?? `record ${shortId(c.id)}`} on the map`}
                              onClick={(e) => {
                                e.stopPropagation();
                                flyTo(c);
                              }}
                            >
                              {shortId(c.id)}
                            </button>
                            <button
                              type="button"
                              className="ml-2 text-2xs text-accent hover:underline"
                              aria-label={`Compare ${c.name ?? `record ${shortId(c.id)}`}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setComparing(c);
                              }}
                            >
                              Compare
                            </button>
                          </td>
                          <td className="px-2 py-1.5">
                            <span className="mr-1.5 inline-flex items-center gap-1 rounded border border-border bg-surface-0 px-1.5 py-0.5 text-2xs font-medium text-ink-0">
                              <KindGlyph kind={c.kind} />
                              {KIND_LABEL[c.kind]}
                            </span>
                            {c.kind === 'changed' ? (
                              <span className="text-xs">{changeSummary(c)}</span>
                            ) : null}
                            {c.kind === 'moved' ? (
                              <span className="text-xs">to a new place</span>
                            ) : null}
                            {chip ? (
                              <span className="ml-1.5 inline-block whitespace-nowrap rounded bg-warn/15 px-1.5 py-0.5 text-2xs text-ink-0">
                                {chip}
                              </span>
                            ) : null}
                          </td>
                          <td className="px-2 py-1.5 text-xs">
                            {c.editors.map((p) => p.name).join(', ')}
                            {c.alsoEditedBy.length > 0 ? (
                              <span className="ml-1 text-muted">
                                + {c.alsoEditedBy.map((p) => p.name).join(', ')}
                              </span>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                    {rows.length === 0 && !rowsBusy ? (
                      <tr>
                        <td colSpan={4} className="px-3 py-6 text-center text-sm text-muted">
                          No records match these filters.
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              <div className="mt-2 flex items-center gap-3 text-xs text-muted">
                {rowsBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {nextAfter ? (
                  <button
                    type="button"
                    className="text-accent hover:underline"
                    onClick={() =>
                      search && void loadRows(search.id, filters, nextAfter, generation.current)
                    }
                  >
                    Show 100 more
                  </button>
                ) : null}
                {rows.length > 0 && rows.every((r) => !r.name) ? (
                  <span>
                    This layer has no name field, so records show the start of their id. Use the map
                    and the Who column to tell them apart.
                  </span>
                ) : null}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className={btn}
                  disabled={!summary || summary.total === 0 || summary.total > max || selectAllBusy}
                  onClick={() => void selectAllShown()}
                >
                  {selectAllBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5" />
                  )}
                  Choose the {(summary?.total ?? 0).toLocaleString()} shown
                </button>
                {summary && summary.total > max ? (
                  <span className="text-xs text-muted">
                    That is more than {max.toLocaleString()}, the most one restore can do. Narrow it
                    down first.
                  </span>
                ) : null}
                {chosen.size > 0 ? (
                  <button
                    type="button"
                    className="text-xs text-accent hover:underline"
                    onClick={() => setChosen(new Map())}
                  >
                    Clear the {chosen.size.toLocaleString()} chosen
                  </button>
                ) : null}
              </div>
            </div>
            <div className="min-w-0 lg:sticky lg:top-4 lg:self-start">
              <RestoreMap
                itemId={itemId}
                layerId={layerId}
                searchId={search.id}
                filters={filters}
                chosen={chosenList}
                fit={fit}
                focus={focus}
                drawing={drawing}
                corners={corners}
                area={filters.area ?? null}
                onCorner={(p) => setCorners((c) => (c.length < MAX_AREA_CORNERS ? [...c, p] : c))}
                height={560}
                onView={(b) => {
                  view.current = b;
                }}
              />
            </div>
          </div>

          <div className="mt-5 flex items-center gap-2">
            <button type="button" className={btn} onClick={() => setStep('when')}>
              <ArrowLeft className="h-3.5 w-3.5" /> Back
            </button>
            <button
              type="button"
              className={btnPrimary}
              disabled={noChosen}
              onClick={() => setStep('decide')}
            >
              Continue ({chosen.size.toLocaleString()} chosen)
            </button>
          </div>
        </section>
      ) : null}

      {step === 'decide' ? (
        <section className="max-w-3xl space-y-5">
          <p className="text-sm">
            <strong>{review.chosen.toLocaleString()}</strong>{' '}
            {review.chosen === 1 ? 'record' : 'records'} chosen. Say how to put them back.
          </p>
          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-medium text-ink-0">What to put back</legend>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                checked={mode === 'fields'}
                onChange={() => setMode('fields')}
                className="mt-1"
              />
              <span>
                <strong>Only what the mistaken edits changed</strong> (recommended). Other
                people&apos;s good edits to the same records stay. A field that was changed again
                afterwards is left alone and listed.
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="mode"
                checked={mode === 'whole'}
                onChange={() => setMode('whole')}
                className="mt-1"
              />
              <span>
                <strong>The whole record, as it was</strong>. Any record somebody else edited as
                well is left alone.
              </span>
            </label>
          </fieldset>
          {asked.added > 0 ? (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={removeAdded}
                onChange={(e) => setRemoveAdded(e.target.checked)}
                className="mt-1"
              />
              <span>
                Also remove the {asked.added.toLocaleString()}{' '}
                {asked.added === 1 ? 'record' : 'records'} that were added in this period. A record
                that has related records or was edited since is kept.
              </span>
            </label>
          ) : null}
          {asked.editedAfter > 0 ? (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={includeEditedAfter}
                onChange={(e) => setIncludeEditedAfter(e.target.checked)}
                className="mt-1"
              />
              <span>
                Also act on the {asked.editedAfter.toLocaleString()}{' '}
                {asked.editedAfter === 1 ? 'record' : 'records'} edited again after the period. Only
                fields that still hold the mistaken value are put back. Left unticked, they are left
                alone.
              </span>
            </label>
          ) : null}
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {planLines(review).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          {leftAloneLines(review).length > 0 ? (
            <div>
              <p className="mb-1 text-sm font-medium">Left alone</p>
              <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
                {leftAloneLines(review).map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="flex items-center gap-2">
            <button type="button" className={btn} onClick={() => setStep('find')}>
              <ArrowLeft className="h-3.5 w-3.5" /> Back
            </button>
            <button type="button" className={btnPrimary} onClick={() => setStep('review')}>
              Review
            </button>
          </div>
        </section>
      ) : null}

      {step === 'review' && search ? (
        <section className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          <div className="space-y-3">
            <div className="rounded-md border border-border bg-surface-0 px-3 py-2 text-sm font-medium">
              Up to {review.count.toLocaleString()} {review.count === 1 ? 'record' : 'records'} will
              be restored
              {review.leftAlone.length > 0
                ? `, ${review.leftAlone.length.toLocaleString()} left alone`
                : ''}
            </div>
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {planLines(review).map((l) => (
                <li key={l}>{l}</li>
              ))}
              {review.count === 0 ? (
                <li>Nothing. Every chosen record would be left alone.</li>
              ) : null}
            </ul>
            {leftAloneLines(review).length > 0 ? (
              <div className="rounded-md border border-border bg-surface-1 p-3">
                <p className="mb-1 text-sm font-medium">
                  Left alone ({review.leftAlone.length.toLocaleString()})
                </p>
                <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
                  {leftAloneLines(review).map((l) => (
                    <li key={l}>{l}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="rounded-md border border-border bg-surface-0 p-3">
              <p className="mb-1 text-sm font-medium">Edited by</p>
              <table className="w-full text-sm">
                <tbody className="divide-y divide-border">
                  {review.people.slice(0, 5).map((p) => (
                    <tr key={p.name}>
                      <td className="py-1">{p.name}</td>
                      <td className="py-1 text-right">{p.records.toLocaleString()}</td>
                    </tr>
                  ))}
                  {review.people.length > 5 ? (
                    <tr>
                      <td className="py-1">{review.people.length - 5} other people</td>
                      <td className="py-1 text-right">
                        {review.people
                          .slice(5)
                          .reduce((n, p) => n + p.records, 0)
                          .toLocaleString()}
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            {review.warnings.length > 0 ? (
              <div className="rounded-md border border-warn/40 bg-warn/10 p-3 text-sm" role="note">
                <p className="mb-1 font-medium">Check this selection.</p>
                <ul className="list-disc space-y-1 pl-5">
                  {review.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="rounded-md border border-success/40 bg-success/10 p-3 text-sm">
                One person, one area. This looks like a single mistake.
              </p>
            )}
            {review.tooMany ? (
              <p role="alert" className="text-sm text-danger">
                That is more than {max.toLocaleString()} records, the most one restore can do. Go
                back and choose fewer.
              </p>
            ) : null}
            {review.needsTypedCount ? (
              <label className="block rounded-md border border-border bg-surface-0 p-3 text-sm">
                To continue, type the number of records:
                <input
                  className={`${input} ml-2 w-24`}
                  inputMode="numeric"
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  aria-label="Type the number of records to confirm"
                />
              </label>
            ) : null}
            <p className="text-xs text-muted">
              Nothing is overwritten that someone changed since. You can undo this restore
              afterwards.
            </p>
            {review.count > direct ? (
              <p className="rounded-md border border-border bg-surface-0 p-3 text-sm">
                This is a big restore ({review.count.toLocaleString()} records). It runs in the
                background, a few hundred records at a time. You can leave this page and come back
                to it from Earlier restores.
              </p>
            ) : null}
            {checking ? (
              <p role="status" className="flex items-center gap-2 text-sm text-muted">
                <Loader2 className="h-4 w-4 animate-spin" />
                The answer was lost. Checking whether it ran...
              </p>
            ) : null}
            <p className="text-xs text-muted">
              Each record is checked again when you press Restore, so the number can be lower. The
              result page shows exactly what happened.
            </p>
            {applyErr ? (
              <p role="alert" className="flex items-start gap-2 text-sm text-danger">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                {applyErr}
              </p>
            ) : null}
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={btnPrimary}
                disabled={applying || checking || review.tooMany || !typedOk || review.count === 0}
                onClick={() => void doApply()}
              >
                {applying ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RotateCcw className="h-4 w-4" />
                )}
                Restore up to {review.count.toLocaleString()}{' '}
                {review.count === 1 ? 'record' : 'records'}
              </button>
              <button
                type="button"
                className={btn}
                onClick={() => setStep('find')}
                disabled={applying}
              >
                Back and narrow it down
              </button>
            </div>
          </div>
          <RestoreMap
            itemId={itemId}
            layerId={layerId}
            searchId={search.id}
            filters={{}}
            chosen={review.acted}
            leftAlone={leftAloneList}
            dimOthers
            fit={fit}
            focus={focus}
            height={460}
            className="self-start"
          />
        </section>
      ) : null}

      {comparing && search ? (
        <CompareDialog
          system={system}
          url={`${api}/searches/${search.id}/records/${comparing.id}`}
          recordId={comparing.id}
          recordName={comparing.name ?? null}
          locale={fmt.locale}
          onClose={() => setComparing(null)}
        />
      ) : null}

      {step === 'done' && run ? (
        <DoneStep
          run={run}
          rows={runRows}
          layerLabel={layerLabel}
          itemId={itemId}
          confirmUndo={confirmUndo}
          setConfirmUndo={setConfirmUndo}
          undoing={undoing}
          undoErr={undoErr}
          onUndo={() => void doUndo()}
          onStop={() => void doStop()}
          onAgain={restart}
        />
      ) : null}
    </div>
  );
}

const COUNT_LABEL: Array<[string, string]> = [
  ['restored', 'restored'],
  ['partly', 'restored in part (a field was changed again)'],
  ['skipped', 'left alone'],
];

function DoneStep(props: {
  run: RunView;
  rows: RunRow[];
  layerLabel: string;
  itemId: string;
  confirmUndo: boolean;
  setConfirmUndo: (v: boolean) => void;
  undoing: boolean;
  undoErr: string | null;
  onUndo: () => void;
  onStop: () => void;
  onAgain: () => void;
}) {
  const { run, rows } = props;
  const active = runIsActive(run);
  const progress = runProgress(run);
  const undone = run.status === 'undone';
  const more = Math.max(0, (run.counts.skipped ?? 0) + (run.counts.partly ?? 0) - rows.length);
  const partial = run.status === 'partial';
  return (
    <section className="max-w-3xl space-y-4">
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        {undone ? <Undo2 className="h-5 w-5" /> : <Check className="h-5 w-5 text-success" />}
        {run.status === 'queued'
          ? 'The restore is waiting to start'
          : run.status === 'applying'
            ? 'The restore is running'
            : run.status === 'undoing'
              ? 'The restore is being undone'
              : run.status === 'cancelled'
                ? 'The restore was stopped before it started'
                : undone
                  ? 'The restore was undone'
                  : partial
                    ? 'The restore stopped part of the way'
                    : 'The restore is done'}
      </h2>
      {active ? (
        <div className="space-y-1" role="status">
          {progress ? (
            <>
              <div
                className="h-2 w-full overflow-hidden rounded-full bg-surface-2"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.done}
              >
                <div
                  className="h-full bg-accent"
                  style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }}
                />
              </div>
              <p className="text-sm">
                {progress.done.toLocaleString()} of {progress.total.toLocaleString()} records
                {run.status === 'undoing' ? ' undone' : ' done'}
              </p>
            </>
          ) : null}
          <p className="text-sm text-muted">
            {run.status === 'queued'
              ? 'It starts in a moment and runs in the background. '
              : 'It is running in the background. '}
            You can leave this page. Come back to it from Earlier restores.
          </p>
        </div>
      ) : null}
      {run.note ? (
        <p role="alert" className="flex items-start gap-2 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" />
          {run.note}
        </p>
      ) : null}
      {partial ? (
        <p className="text-sm text-muted">
          Some records were restored before it stopped. You can undo what was done, or run the
          search again.
        </p>
      ) : null}
      <ul className="space-y-1 text-sm">
        {COUNT_LABEL.map(([k, label]) =>
          (run.counts[k] ?? 0) > 0 ? (
            <li key={k}>
              <strong>{(run.counts[k] ?? 0).toLocaleString()}</strong> {label}
            </li>
          ) : null,
        )}
      </ul>
      {undone && run.undoCounts ? (
        <p className="text-sm">
          {run.undoneBy ? <>Undone by {run.undoneBy.name}. </> : null}Undo put back{' '}
          <strong>{(run.undoCounts.undone ?? 0).toLocaleString()}</strong> records
          {(run.undoCounts.skipped ?? 0) > 0
            ? ` and left ${(run.undoCounts.skipped ?? 0).toLocaleString()} alone because they were edited since`
            : ''}
          .
        </p>
      ) : null}

      {rows.length > 0 ? (
        <div>
          <p className="mb-1 text-sm font-medium">Left alone, or only partly restored</p>
          <ul className="max-h-72 divide-y divide-border overflow-auto rounded-md border border-border bg-surface-0 text-sm">
            {rows.map((r) => (
              <li key={r.id} className="px-3 py-1.5">
                {r.name ? <strong className="mr-2 font-medium">{r.name}</strong> : null}
                <span className="mr-2 font-mono text-xs text-muted">{shortId(r.id)}</span>
                {r.message ??
                  (r.leftFields.length > 0
                    ? `${r.leftFields.join(', ')} ${r.leftFields.length === 1 ? 'was' : 'were'} changed again${r.leftBy ? ` by ${r.leftBy}` : ''}, so left as it is.`
                    : 'Left alone.')}
              </li>
            ))}
          </ul>
          {more > 0 ? (
            <p className="mt-1 text-xs text-muted">
              and {more.toLocaleString()} more were left alone too.
            </p>
          ) : null}
        </div>
      ) : null}

      {props.undoErr ? (
        <p role="alert" className="flex items-start gap-2 text-sm text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          {props.undoErr}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {active ? (
          <button type="button" className={btn} disabled={props.undoing} onClick={props.onStop}>
            {run.status === 'undoing' ? 'Stop the undo' : 'Stop it'}
          </button>
        ) : null}
        {!undone && !active && run.status !== 'cancelled' ? (
          props.confirmUndo ? (
            <>
              <span className="text-sm">
                Undo this restore? Records someone has edited since keep their edit.
              </span>
              <button
                type="button"
                className={btnPrimary}
                disabled={props.undoing}
                onClick={props.onUndo}
              >
                {props.undoing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Undo2 className="h-4 w-4" />
                )}
                Yes, undo it
              </button>
              <button
                type="button"
                className={btn}
                disabled={props.undoing}
                onClick={() => props.setConfirmUndo(false)}
              >
                Keep the restore
              </button>
            </>
          ) : (
            <button type="button" className={btn} onClick={() => props.setConfirmUndo(true)}>
              <Undo2 className="h-4 w-4" /> Undo this restore
            </button>
          )
        ) : null}
        <button type="button" className={btn} onClick={props.onAgain}>
          Restore something else
        </button>
        <Link href={`/items/${props.itemId}`} className="text-sm text-accent hover:underline">
          Back to the layer
        </Link>
      </div>
    </section>
  );
}

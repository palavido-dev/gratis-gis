// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

/**
 * Travel time areas for every place in a layer (#1359).
 *
 * Reads up to 200 places from the layer here (so the server never
 * touches anyone's data on this path), sends them with the settings,
 * and watches the background job that draws them. The result is a new
 * polygon layer. Closing the page does not stop the job: coming back,
 * the guide picks the running batch up again.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Loader2, Route } from 'lucide-react';
import type { FeatureField } from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import {
  BatchBusyError,
  MAX_BATCH_PLACES,
  batchPercent,
  cancelBatch,
  fetchBatch,
  fetchRecentBatches,
  guessCoordinateFields,
  guessLabelField,
  isBatchActive,
  readLayerPlaces,
  startBatch,
  type BatchJob,
} from '@/lib/travel-time-batch';
import {
  DEFAULT_TRAVEL_MINUTES,
  TRAVEL_BY,
  TRAVEL_DIRECTIONS,
  TRAVEL_MINUTES,
  fetchTravelAvailable,
  parseCustomMinutes,
  toggleMinutes,
  type TravelBy,
  type TravelDirection,
} from '@/lib/travel-time';

interface Props {
  defaultOpen?: boolean;
  itemId: string;
  layerKey: string;
  sourceLabel: string;
  /** null for a table with no geometry. */
  geometryType: string | null | undefined;
  fields: FeatureField[];
}

const POLL_MS = 2000;

const chip = (on: boolean) =>
  `h-7 rounded-full border px-2.5 text-2xs ${
    on
      ? 'border-accent bg-accent/15 font-medium text-ink-0'
      : 'border-border text-ink-1 hover:bg-surface-2'
  }`;

export function AnalyzeTravelTimeGuide({
  itemId,
  layerKey,
  sourceLabel,
  geometryType,
  fields,
  defaultOpen = false,
}: Props) {
  const t = useT();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const [title, setTitle] = useState('');
  const [by, setBy] = useState<TravelBy>('auto');
  const [direction, setDirection] = useState<TravelDirection>('from');
  const [times, setTimes] = useState<number[]>([...DEFAULT_TRAVEL_MINUTES]);
  const [custom, setCustom] = useState('');
  const [labelField, setLabelField] = useState<string>('');
  const guess = useMemo(() => guessCoordinateFields(fields), [fields]);
  const [lonField, setLonField] = useState<string>(guess.lon ?? '');
  const [latField, setLatField] = useState<string>(guess.lat ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [job, setJob] = useState<BatchJob | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const isTable = !geometryType;
  const numericFields = useMemo(() => fields.filter((f) => f.type === 'number'), [fields]);
  const textFields = useMemo(() => fields.filter((f) => f.type === 'string'), [fields]);
  const suggestedTitle = t('analyzeWorkbench.travelBatchDefaultTitle', { layer: sourceLabel });

  useEffect(() => {
    const ctl = new AbortController();
    void fetchTravelAvailable(ctl.signal).then(setAvailable);
    return () => ctl.abort();
  }, []);

  useEffect(() => {
    setLabelField(guessLabelField(fields) ?? '');
  }, [fields]);

  // Pick a running batch back up, so closing the page did not lose it.
  useEffect(() => {
    if (!open || available !== true) return;
    let live = true;
    void fetchRecentBatches().then((jobs) => {
      if (!live) return;
      const running = jobs.find((j) => isBatchActive(j.state));
      if (running) setJob((cur) => cur ?? running);
    });
    return () => {
      live = false;
    };
  }, [open, available]);

  const jobId = job && isBatchActive(job.state) ? job.id : null;
  useEffect(() => {
    if (!jobId) return;
    let live = true;
    const timer = setInterval(() => {
      void fetchBatch(jobId)
        .then((next) => {
          if (!live) return;
          // Gone (purged, or no longer visible): end the watch instead of polling forever.
          if (next) setJob(next);
          else setJob((cur) => (cur && cur.id === jobId ? { ...cur, state: 'failed' } : cur));
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [jobId]);

  const canStart =
    !busy &&
    !jobId &&
    times.length > 0 &&
    (!isTable || (lonField !== '' && latField !== '' && lonField !== latField));

  const start = useCallback(async () => {
    if (!canStart) return;
    setBusy(true);
    setProblem(null);
    setNote(null);
    setJob(null);
    try {
      const read = await readLayerPlaces(
        itemId,
        layerKey,
        {
          labelField: labelField || undefined,
          ...(isTable ? { lonField, latField } : {}),
        },
        t('analyzeWorkbench.travelBatchReadFailed'),
      );
      if (!read.ok) {
        setProblem(
          read.reason === 'tooMany'
            ? t('analyzeWorkbench.travelBatchTooMany', { max: MAX_BATCH_PLACES })
            : t('analyzeWorkbench.travelBatchNoPlaces'),
        );
        return;
      }
      if (read.withoutPosition > 0) {
        setNote(t('analyzeWorkbench.travelBatchNoPosition', { count: read.withoutPosition }));
      }
      const { job: queued } = await startBatch(
        {
          title: title.trim() || suggestedTitle,
          mode: by,
          direction,
          minutes: times,
          points: read.places,
        },
        t('analyzeWorkbench.travelBatchStartFailed'),
      );
      setJob(queued);
    } catch (err) {
      if (err instanceof BatchBusyError) setProblem(t('analyzeWorkbench.travelBatchBusy'));
      else setProblem(err instanceof Error ? err.message : t('analyzeWorkbench.travelBatchStartFailed'));
    } finally {
      setBusy(false);
    }
  }, [canStart, itemId, layerKey, labelField, isTable, lonField, latField, title, suggestedTitle, by, direction, times, t]);

  async function stop(): Promise<void> {
    if (!job) return;
    const next = await cancelBatch(job.id);
    if (next) setJob(next);
    else toast.error(t('analyzeWorkbench.travelBatchCancelFailed'));
  }

  if (available !== true) return null;
  if (isTable && numericFields.length < 2) return null;
  if (!isTable && geometryType !== 'point') return null;

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={t('analyzeWorkbench.travelBatchActionTitle')}
        className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-1 px-2 py-0.5 text-2xs text-ink-1 hover:bg-surface-2"
      >
        <Route className="h-3 w-3" aria-hidden />
        {t('analyzeWorkbench.travelBatchAction')}
      </button>
    );
  }

  const finished = job && !isBatchActive(job.state);
  const skippedTotal = job ? job.skipped.outside + job.skipped.failed : 0;

  return (
    <div className="w-full space-y-2 rounded-md border border-border bg-surface-1 p-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-xs font-medium text-ink-0">{t('analyzeWorkbench.travelBatchHeading')}</p>
          <p className="text-2xs text-muted">
            {t('analyzeWorkbench.travelBatchIntro', { max: MAX_BATCH_PLACES })}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="h-7 rounded-md border border-border bg-surface-0 px-2 text-2xs text-ink-1 hover:bg-surface-2"
        >
          {t('analyzeWorkbench.cancel')}
        </button>
      </div>

      {jobId || finished ? null : (
        <>
          {isTable ? (
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ['travelBatchLonField', lonField, setLonField],
                  ['travelBatchLatField', latField, setLatField],
                ] as const
              ).map(([key, value, set]) => (
                <label key={key} className="flex min-w-[9rem] flex-1 flex-col gap-0.5 text-2xs text-ink-1">
                  <span>{t(`analyzeWorkbench.${key}`)}</span>
                  <select
                    value={value}
                    onChange={(e) => set(e.target.value)}
                    disabled={busy}
                    className="h-7 rounded-md border border-border bg-surface-0 px-1.5 text-xs text-ink-0"
                  >
                    <option value="">{t('analyzeWorkbench.travelBatchPickField')}</option>
                    {numericFields.map((f) => (
                      <option key={f.name} value={f.name}>
                        {f.label || f.name}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <label className="flex min-w-[10rem] flex-1 flex-col gap-0.5 text-2xs text-ink-1">
              <span>{t('analyzeWorkbench.travelBatchNameBy')}</span>
              <select
                value={labelField}
                onChange={(e) => setLabelField(e.target.value)}
                disabled={busy}
                className="h-7 rounded-md border border-border bg-surface-0 px-1.5 text-xs text-ink-0"
              >
                <option value="">{t('analyzeWorkbench.travelBatchNoName')}</option>
                {textFields.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.label || f.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-[12rem] flex-1 flex-col gap-0.5 text-2xs text-ink-1">
              <span>{t('analyzeWorkbench.derivedTitle')}</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={suggestedTitle}
                disabled={busy}
                className="h-7 rounded-md border border-border bg-surface-0 px-2 text-xs text-ink-0"
              />
            </label>
          </div>

          <div role="radiogroup" aria-label={t('whatsHere.travelHeading')} className="flex gap-1">
            {TRAVEL_BY.map((b) => (
              <button
                key={b}
                type="button"
                role="radio"
                aria-checked={by === b}
                onClick={() => setBy(b)}
                className={`inline-flex h-7 flex-1 items-center justify-center rounded border text-2xs ${
                  by === b
                    ? 'border-accent bg-accent/15 font-medium text-ink-0'
                    : 'border-border text-ink-1 hover:bg-surface-2'
                }`}
              >
                {t(`whatsHere.travelBy.${b}`)}
              </button>
            ))}
          </div>

          <div role="radiogroup" aria-label={t('whatsHere.travelDirectionHeading')} className="flex gap-1">
            {TRAVEL_DIRECTIONS.map((d) => (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={direction === d}
                onClick={() => setDirection(d)}
                className={`inline-flex h-7 flex-1 items-center justify-center rounded border px-1 text-2xs ${
                  direction === d
                    ? 'border-accent bg-accent/15 font-medium text-ink-0'
                    : 'border-border text-ink-1 hover:bg-surface-2'
                }`}
              >
                {t(d === 'from' ? 'analyzeWorkbench.travelBatchFromEach' : 'analyzeWorkbench.travelBatchToEach')}
              </button>
            ))}
          </div>

          <div>
            <p className="mb-1 text-2xs text-muted">{t('whatsHere.travelMinutesHeading')}</p>
            <div className="flex flex-wrap gap-1">
              {[...new Set([...TRAVEL_MINUTES, ...times])]
                .sort((a, b) => a - b)
                .map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={times.includes(m)}
                    onClick={() => setTimes((cur) => toggleMinutes(cur, m))}
                    className={chip(times.includes(m))}
                  >
                    {t('whatsHere.travelMinutes', { count: m })}
                  </button>
                ))}
            </div>
            <form
              className="mt-1.5 flex flex-wrap items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                const n = parseCustomMinutes(custom);
                if (n === null) return;
                setTimes((cur) => (cur.includes(n) ? cur : toggleMinutes(cur, n)));
                setCustom('');
              }}
            >
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={60}
                step={1}
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                aria-label={t('whatsHere.travelCustomLabel')}
                placeholder={t('whatsHere.travelCustomHint')}
                className="h-7 w-36 rounded border border-border bg-surface-0 px-2 text-xs text-ink-0"
              />
              <button
                type="submit"
                disabled={parseCustomMinutes(custom) === null || times.length >= 4}
                className="h-7 rounded border border-border px-2.5 text-2xs text-ink-1 hover:bg-surface-2 disabled:opacity-50"
              >
                {t('whatsHere.travelCustomAdd')}
              </button>
              {custom.trim() !== '' && parseCustomMinutes(custom) === null ? (
                <p role="status" className="w-full text-2xs text-danger">
                  {t('whatsHere.travelCustomInvalid')}
                </p>
              ) : null}
            </form>
          </div>

          <p className="text-2xs text-muted">{t('whatsHere.travelEstimate')}</p>
          {problem ? (
            <p role="alert" className="text-2xs text-danger">
              {problem}
            </p>
          ) : null}
          <button
            type="button"
            onClick={() => void start()}
            disabled={!canStart}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-ink-1 px-2.5 text-xs font-medium text-surface-0 hover:opacity-90 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : null}
            {busy ? t('analyzeWorkbench.travelBatchStarting') : t('analyzeWorkbench.travelBatchStart')}
          </button>
        </>
      )}

      {note && jobId ? <p className="text-2xs text-muted">{note}</p> : null}

      {job && jobId ? (
        <div className="space-y-1.5" aria-live="polite">
          <p className="text-2xs text-muted">{t('analyzeWorkbench.travelBatchName', { title: job.title })}</p>
          <p className="text-xs text-ink-0">
            {job.state === 'queued'
              ? t('analyzeWorkbench.travelBatchQueued')
              : job.state === 'cancel_requested'
                ? t('analyzeWorkbench.travelBatchStopping')
                : t('analyzeWorkbench.travelBatchProgress', {
                    done: job.processed,
                    total: job.total,
                  })}
          </p>
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={batchPercent(job)}
            className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2"
          >
            <div className="h-full bg-accent" style={{ width: `${batchPercent(job)}%` }} />
          </div>
          <p className="text-2xs text-muted">{t('analyzeWorkbench.travelBatchLeaveHint')}</p>
          {job.state !== 'cancel_requested' ? (
            <button
              type="button"
              onClick={() => void stop()}
              className="h-7 rounded-md border border-border bg-surface-0 px-2.5 text-2xs text-ink-1 hover:bg-surface-2"
            >
              {t('analyzeWorkbench.travelBatchStop')}
            </button>
          ) : null}
        </div>
      ) : null}

      {job && finished ? (
        <div className="space-y-1.5" aria-live="polite">
          <p className="text-2xs text-muted">{t('analyzeWorkbench.travelBatchName', { title: job.title })}</p>
          {job.state === 'succeeded' && job.targetItemId ? (
            <>
              <p className="text-xs text-ink-0">
                {t('analyzeWorkbench.travelBatchDone', { drawn: job.drawn, total: job.total })}
              </p>
              <Link
                href={`/items/${job.targetItemId}`}
                className="inline-flex h-7 items-center rounded-md bg-ink-1 px-2.5 text-xs font-medium text-surface-0 hover:opacity-90"
              >
                {t('analyzeWorkbench.travelBatchOpen')}
              </Link>
            </>
          ) : (
            <p role="alert" className="text-xs text-danger">
              {job.state === 'cancelled'
                ? t('analyzeWorkbench.travelBatchCancelled')
                : t('analyzeWorkbench.travelBatchFailed')}
            </p>
          )}
          {skippedTotal > 0 ? (
            <p className="text-2xs text-muted">
              {[
                job.skipped.outside > 0
                  ? t('analyzeWorkbench.travelBatchSkippedOutside', { count: job.skipped.outside })
                  : null,
                job.skipped.failed > 0
                  ? t('analyzeWorkbench.travelBatchSkippedFailed', { count: job.skipped.failed })
                  : null,
              ]
                .filter(Boolean)
                .join(' ')}
            </p>
          ) : null}
          {note ? <p className="text-2xs text-muted">{note}</p> : null}
          <button
            type="button"
            onClick={() => {
              setJob(null);
              setNote(null);
              setProblem(null);
            }}
            className="h-7 rounded-md border border-border bg-surface-0 px-2.5 text-2xs text-ink-1 hover:bg-surface-2"
          >
            {t('analyzeWorkbench.travelBatchAgain')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

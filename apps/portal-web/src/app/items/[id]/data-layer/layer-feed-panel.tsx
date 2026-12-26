// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, Rss } from 'lucide-react';

import { parseApiError } from '@/lib/api-error';
import { useFormat } from '@/lib/i18n/format';
import { useT } from '@/lib/i18n/locale-context';
import {
  EMPTY_FEED_FORM,
  FEED_FORMATS,
  FEED_INTERVALS,
  feedHealth,
  formFromFeed,
  formProblem,
  previewBody,
  saveBody,
  type FeedForm,
  type FeedView,
} from '@/lib/layer-feed';

interface Props {
  itemId: string;
  layerId: string;
  fields: ReadonlyArray<{ name: string; label?: string }>;
}

interface Preview {
  total: number;
  withGeometry: number;
  columns: string[];
  sample: Array<Record<string, unknown>>;
  layerFields: Array<{ name: string; label: string; type: string }>;
  suggestedMap: Record<string, string>;
}

const inputClass =
  'mt-0.5 w-full rounded border border-border bg-surface-1 px-1.5 py-1 text-xs text-ink-0';
const buttonClass =
  'inline-flex items-center rounded border border-border bg-surface-1 px-2 py-1 text-2xs text-ink-1 hover:bg-surface-2 disabled:opacity-50';
const primaryClass =
  'inline-flex items-center rounded border border-border bg-accent px-2 py-1 text-2xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50';

/**
 * A layer that refreshes itself from a web address on a schedule
 * (#871). Shows the last run, and for an owner or org admin the setup
 * form: address, format, how to refresh, key field, schedule and an
 * optional access key. The key is write only: the server never
 * returns it, so an existing key shows as "saved" and is replaced only
 * when something is typed.
 */
export function LayerFeedPanel({ itemId, layerId, fields }: Props) {
  const t = useT();
  const fmt = useFormat();
  const base = `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(layerId)}/feed`;
  const [feed, setFeed] = useState<FeedView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<FeedForm>(EMPTY_FEED_FORM);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<'check' | 'save' | 'run' | 'remove' | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(base, { cache: 'no-store' });
      if (res.ok) {
        setFeed(((await res.json()) as { feed: FeedView | null }).feed);
      }
    } catch {
      /* the panel stays closed; the rest of the page works */
    } finally {
      setLoaded(true);
    }
  }, [base]);

  useEffect(() => {
    void load();
  }, [load]);

  // While a refresh is queued or running, look again every few seconds.
  useEffect(() => {
    if (!feed || editing) return;
    const waiting = feed.running || new Date(feed.nextRunAt).getTime() <= Date.now();
    if (!waiting) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [feed, editing, load]);

  function set<K extends keyof FeedForm>(key: K, value: FeedForm[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function openForm() {
    setForm(feed ? formFromFeed(feed) : EMPTY_FEED_FORM);
    setPreview(null);
    setMessage(null);
    setConfirmRemove(false);
    setEditing(true);
  }

  async function check() {
    setBusy('check');
    setMessage(null);
    try {
      const res = await fetch(`${base}/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(previewBody(form)),
      });
      if (!res.ok) {
        setMessage({ kind: 'error', text: await parseApiError(res, t('layerFeed.checkFailed')) });
        setPreview(null);
        return;
      }
      const result = (await res.json()) as Preview;
      setPreview(result);
      // Start the mapper from what a refresh would do on its own.
      setForm((f) => ({ ...f, fieldMap: f.fieldMap ?? result.suggestedMap }));
    } catch {
      setMessage({ kind: 'error', text: t('layerFeed.checkFailed') });
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    setBusy('save');
    setMessage(null);
    try {
      const res = await fetch(base, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(saveBody(form)),
      });
      if (!res.ok) {
        setMessage({ kind: 'error', text: await parseApiError(res, t('layerFeed.saveFailed')) });
        return;
      }
      setFeed(((await res.json()) as { feed: FeedView }).feed);
      setEditing(false);
      setMessage({ kind: 'ok', text: t('layerFeed.saved') });
    } catch {
      setMessage({ kind: 'error', text: t('layerFeed.saveFailed') });
    } finally {
      setBusy(null);
    }
  }

  async function refreshNow() {
    setBusy('run');
    setMessage(null);
    try {
      const res = await fetch(`${base}/run`, { method: 'POST' });
      if (!res.ok) {
        setMessage({ kind: 'error', text: await parseApiError(res, t('layerFeed.runFailed')) });
        return;
      }
      setFeed(((await res.json()) as { feed: FeedView }).feed);
      setMessage({ kind: 'ok', text: t('layerFeed.runQueued') });
    } catch {
      setMessage({ kind: 'error', text: t('layerFeed.runFailed') });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    setBusy('remove');
    try {
      const res = await fetch(base, { method: 'DELETE' });
      if (!res.ok) {
        setMessage({ kind: 'error', text: await parseApiError(res, t('layerFeed.removeFailed')) });
        return;
      }
      setFeed(null);
      setEditing(false);
      setMessage(null);
    } catch {
      setMessage({ kind: 'error', text: t('layerFeed.removeFailed') });
    } finally {
      setBusy(null);
      setConfirmRemove(false);
    }
  }

  if (!loaded) return null;
  const problem = formProblem(form, feed?.hasSecret ?? false);
  const health = feed ? feedHealth(feed) : null;

  return (
    <section className="mt-2 rounded-md border border-border bg-surface-0 px-2.5 py-2" aria-label={t('layerFeed.title')}>
      <header className="flex flex-wrap items-center gap-2">
        <Rss className="h-3.5 w-3.5 text-muted" />
        <h3 className="text-2xs font-medium uppercase tracking-wide text-muted">{t('layerFeed.title')}</h3>
        {feed && !editing ? (
          <span className="ml-auto flex flex-wrap gap-2">
            <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void refreshNow()}>
              {t('layerFeed.refreshNow')}
            </button>
            <button type="button" className={buttonClass} onClick={openForm}>
              {t('layerFeed.edit')}
            </button>
          </span>
        ) : null}
        {!feed && !editing ? (
          <button type="button" className={`${buttonClass} ml-auto`} onClick={openForm}>
            {t('layerFeed.setUp')}
          </button>
        ) : null}
      </header>

      {!feed && !editing ? <p className="mt-1 text-2xs text-muted">{t('layerFeed.intro')}</p> : null}

      {feed && !editing ? (
        <div className="mt-1 space-y-0.5 text-2xs text-ink-1">
          <p className="break-all font-mono text-ink-0">{feed.url}</p>
          <p>
            {t(`layerFeed.health.${health}`)}
            {feed.lastRunAt && (health === 'ok' || health === 'skipped' || health === 'failed')
              ? ` · ${fmt.relativeTime(feed.lastRunAt)}`
              : ''}
          </p>
          {feed.lastStatus === 'ok' ? (
            <p>
              {t('layerFeed.counts', {
                added: fmt.number(feed.lastAdded),
                updated: fmt.number(feed.lastUpdated),
                removed: fmt.number(feed.lastRemoved),
                unchanged: fmt.number(feed.lastUnchanged),
              })}
            </p>
          ) : null}
          {feed.lastError ? (
            <p role="alert" className="text-danger">
              {feed.lastError}
            </p>
          ) : null}
          {feed.lastNote ? <p>{feed.lastNote}</p> : null}
          {feed.failureCount >= 3 ? (
            <p className="text-danger">{t('layerFeed.failuresInRow', { count: feed.failureCount })}</p>
          ) : null}
          {feed.enabled && !feed.running ? (
            <p className="text-muted">{t('layerFeed.nextRun', { when: fmt.relativeTime(feed.nextRunAt) })}</p>
          ) : null}
        </div>
      ) : null}

      {editing ? (
        <form
          className="mt-2 space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!problem) void save();
          }}
        >
          <label className="block text-2xs font-medium text-ink-0">
            {t('layerFeed.url')}
            <input
              type="url"
              className={inputClass}
              value={form.url}
              placeholder="https://"
              onChange={(e) => set('url', e.target.value)}
            />
          </label>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block text-2xs font-medium text-ink-0">
              {t('layerFeed.format')}
              <select
                className={inputClass}
                value={form.format}
                onChange={(e) => set('format', e.target.value as FeedForm['format'])}
              >
                {FEED_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {t(`layerFeed.formats.${f}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-2xs font-medium text-ink-0">
              {t('layerFeed.interval')}
              <select
                className={inputClass}
                value={form.intervalMinutes}
                onChange={(e) => set('intervalMinutes', Number(e.target.value))}
              >
                {[...new Set([...FEED_INTERVALS, form.intervalMinutes])]
                  .sort((a, b) => a - b)
                  .map((m) => (
                    <option key={m} value={m}>
                      {(FEED_INTERVALS as readonly number[]).includes(m)
                        ? t(`layerFeed.intervals.m${m}`)
                        : t('layerFeed.intervalCustom', { minutes: fmt.number(m) })}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {form.format === 'csv' ? (
            <div>
              <div className="grid gap-2 sm:grid-cols-3">
                <label className="block text-2xs font-medium text-ink-0">
                  {t('layerFeed.latField')}
                  <input className={inputClass} value={form.latField} onChange={(e) => set('latField', e.target.value)} />
                </label>
                <label className="block text-2xs font-medium text-ink-0">
                  {t('layerFeed.lonField')}
                  <input className={inputClass} value={form.lonField} onChange={(e) => set('lonField', e.target.value)} />
                </label>
                <label className="block text-2xs font-medium text-ink-0">
                  {t('layerFeed.wktField')}
                  <input className={inputClass} value={form.wktField} onChange={(e) => set('wktField', e.target.value)} />
                </label>
              </div>
              <p className="mt-0.5 text-2xs text-muted">{t('layerFeed.csvHint')}</p>
            </div>
          ) : null}
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block text-2xs font-medium text-ink-0">
              {t('layerFeed.mode')}
              <select className={inputClass} value={form.mode} onChange={(e) => set('mode', e.target.value as FeedForm['mode'])}>
                <option value="upsert">{t('layerFeed.modeUpsert')}</option>
                <option value="replace">{t('layerFeed.modeReplace')}</option>
              </select>
            </label>
            {form.mode === 'upsert' ? (
              <label className="block text-2xs font-medium text-ink-0">
                {t('layerFeed.keyField')}
                <select className={inputClass} value={form.keyField} onChange={(e) => set('keyField', e.target.value)}>
                  <option value="">{t('layerFeed.pickField')}</option>
                  {fields.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.label && f.label !== f.name ? `${f.label} (${f.name})` : f.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
          {form.mode === 'upsert' ? (
            <label className="flex items-center gap-1.5 text-2xs text-ink-0">
              <input
                type="checkbox"
                checked={form.removeMissing}
                onChange={(e) => set('removeMissing', e.target.checked)}
              />
              {t('layerFeed.removeMissing')}
            </label>
          ) : null}
          <label className="block text-2xs font-medium text-ink-0 sm:w-1/2">
            {t('layerFeed.maxDrop')}
            <input
              type="number"
              min={0}
              max={100}
              className={inputClass}
              value={form.maxDropPercent}
              onChange={(e) => set('maxDropPercent', e.target.value)}
            />
          </label>

          <fieldset className="space-y-1 rounded border border-border p-2">
            <legend className="px-1 text-2xs font-medium text-ink-0">{t('layerFeed.accessKey')}</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              <label className="block text-2xs text-ink-0">
                {t('layerFeed.keyPlacement')}
                <select
                  className={inputClass}
                  value={form.authPlacement}
                  onChange={(e) => set('authPlacement', e.target.value as FeedForm['authPlacement'])}
                >
                  <option value="">{t('layerFeed.keyNone')}</option>
                  <option value="header">{t('layerFeed.keyHeader')}</option>
                  <option value="query">{t('layerFeed.keyQuery')}</option>
                </select>
              </label>
              {form.authPlacement !== '' ? (
                <>
                  <label className="block text-2xs text-ink-0">
                    {t('layerFeed.keyName')}
                    <input
                      className={inputClass}
                      value={form.authName}
                      placeholder={form.authPlacement === 'header' ? 'X-Api-Key' : 'token'}
                      onChange={(e) => set('authName', e.target.value)}
                    />
                  </label>
                  <label className="block text-2xs text-ink-0">
                    {t('layerFeed.keyValue')}
                    <input
                      type="password"
                      autoComplete="off"
                      className={inputClass}
                      value={form.secret}
                      onChange={(e) => set('secret', e.target.value)}
                    />
                  </label>
                </>
              ) : null}
            </div>
            {feed?.hasSecret && form.authPlacement !== '' ? (
              <p className="text-2xs text-muted">{t('layerFeed.keySaved')}</p>
            ) : null}
          </fieldset>

          {preview ? (
            <div className="rounded border border-border p-2">
              <p className="text-2xs text-ink-0">
                {t('layerFeed.checkResult', {
                  total: fmt.number(preview.total),
                  withGeometry: fmt.number(preview.withGeometry),
                })}
              </p>
              <p className="mt-1 text-2xs font-medium text-ink-0">{t('layerFeed.mapping')}</p>
              <ul className="mt-0.5 space-y-0.5">
                {preview.columns.map((column) => (
                  <li key={column} className="flex items-center gap-2 text-2xs">
                    <span className="w-1/3 truncate font-mono text-ink-1" title={column}>
                      {column}
                    </span>
                    <select
                      className="w-2/3 rounded border border-border bg-surface-1 px-1 py-0.5 text-2xs text-ink-0"
                      aria-label={column}
                      value={form.fieldMap?.[column] ?? ''}
                      onChange={(e) =>
                        setForm((f) => {
                          const next = { ...(f.fieldMap ?? {}) };
                          if (e.target.value === '') delete next[column];
                          else next[column] = e.target.value;
                          return { ...f, fieldMap: next };
                        })
                      }
                    >
                      <option value="">{t('layerFeed.skipColumn')}</option>
                      {preview.layerFields.map((lf) => (
                        <option key={lf.name} value={lf.name}>
                          {lf.label && lf.label !== lf.name ? `${lf.label} (${lf.name})` : lf.name}
                        </option>
                      ))}
                    </select>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {problem ? <p className="text-2xs text-muted">{t(problem)}</p> : null}
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={primaryClass} disabled={busy !== null || problem !== null}>
              {busy === 'save' ? t('layerFeed.saving') : t('layerFeed.save')}
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={busy !== null || !/^https?:\/\//i.test(form.url.trim())}
              onClick={() => void check()}
            >
              {busy === 'check' ? t('layerFeed.checking') : t('layerFeed.check')}
            </button>
            <button type="button" className={buttonClass} onClick={() => setEditing(false)}>
              {t('layerFeed.cancel')}
            </button>
            {feed ? (
              <button
                type="button"
                className={`${buttonClass} ml-auto text-danger`}
                disabled={busy !== null}
                onClick={() => void remove()}
              >
                {confirmRemove ? t('layerFeed.removeConfirm') : t('layerFeed.remove')}
              </button>
            ) : null}
          </div>
        </form>
      ) : null}

      {message ? (
        <p
          role={message.kind === 'error' ? 'alert' : undefined}
          className={`mt-1.5 inline-flex items-center gap-1 text-2xs ${message.kind === 'error' ? 'text-danger' : 'text-success'}`}
        >
          {message.kind === 'error' ? <AlertTriangle className="h-3 w-3" /> : <Check className="h-3 w-3" />}
          {message.text}
        </p>
      ) : null}
    </section>
  );
}

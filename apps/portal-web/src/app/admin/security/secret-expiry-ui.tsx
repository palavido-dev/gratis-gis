// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { FIELD, Labeled, Notice, SECONDARY } from './sign-in-ui';

/** The end date of a client secret as the server reports it (null when none was entered). */
export interface SecretExpiry {
  expiresOn: string;
  /** Whole days from today. Negative once it has passed. */
  daysLeft: number;
  state: 'ok' | 'soon' | 'week' | 'expired';
}

type T = (key: string, params?: Record<string, string | number>) => string;

/** The end date in plain words, with how long is left. Pure so it can be tested. */
export function expiryText(t: T, e: SecretExpiry): string {
  if (e.state === 'expired') return t('adminSignIn.expEnded', { date: e.expiresOn });
  if (e.daysLeft === 0) return t('adminSignIn.expToday', { date: e.expiresOn });
  if (e.daysLeft === 1) return t('adminSignIn.expLeftOne', { date: e.expiresOn });
  return t('adminSignIn.expLeft', { date: e.expiresOn, days: e.daysLeft });
}

/** A badge for the list of methods: only from 30 days before the end, and red once it has passed. */
export function expiryBadge(t: T, e: SecretExpiry | null | undefined): { tone: 'warn' | 'bad'; text: string } | null {
  if (!e || e.state === 'ok') return null;
  return e.state === 'expired'
    ? { tone: 'bad', text: t('adminSignIn.expBadgeEnded', { date: e.expiresOn }) }
    : { tone: 'warn', text: t('adminSignIn.expBadgeSoon', { date: e.expiresOn }) };
}

/** A date box for the end of a client secret. Empty means none is entered. */
export function SecretEndField({ value, onChange, hint }: { value: string; onChange: (v: string) => void; hint?: string }) {
  const t = useT();
  return (
    <Labeled label={t('adminSignIn.expLabel')} hint={hint ?? t('adminSignIn.expHint')}>
      <input className={FIELD} type="date" value={value} onChange={(e) => onChange(e.target.value)} />
    </Labeled>
  );
}

/**
 * The saved end date of a secret, with the way to enter, change or remove it without touching the secret.
 * `url` is the route that takes `{ kind, expiresOn }`.
 */
export function SecretEndRow({
  url,
  kind,
  value,
  onChanged,
}: {
  url: string;
  kind: 'signin' | 'check';
  value: SecretExpiry | null;
  onChanged: (next: SecretExpiry | null) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(value?.expiresOn ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(expiresOn: string | null) {
    setBusy(true);
    setError(null);
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, expiresOn }),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      const j = (await res?.json().catch(() => null)) as { message?: unknown } | null;
      setError(typeof j?.message === 'string' ? j.message : t('adminSignIn.expErr'));
      return;
    }
    setOpen(false);
    if (expiresOn === null) {
      onChanged(null);
      setDate('');
      return;
    }
    // Re-read the state the server worked out (days left, which notice is due).
    const today = new Date();
    const days = Math.round((Date.parse(`${expiresOn}T00:00:00Z`) - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / 86_400_000);
    onChanged({ expiresOn, daysLeft: days, state: days < 0 ? 'expired' : days <= 7 ? 'week' : days <= 30 ? 'soon' : 'ok' });
  }

  const tone = value?.state === 'expired' ? 'bad' : value && value.state !== 'ok' ? 'warn' : 'plain';
  return (
    <div className="mt-3 text-sm">
      <span className="block font-medium text-ink-0">{t('adminSignIn.expLabel')}</span>
      <p className="mt-0.5 text-ink-1">{value ? expiryText(t, value) : t('adminSignIn.expNone')}</p>
      {tone !== 'plain' ? <Notice tone={tone}>{expiryText(t, value!)}</Notice> : null}
      {open ? (
        <div className="mt-1">
          <input className={FIELD} type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label={t('adminSignIn.expLabel')} />
          <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.expHint')}</p>
          <div className="mt-2 flex gap-2">
            <button type="button" className={SECONDARY} disabled={busy || date === ''} onClick={() => void send(date)}>
              {t('adminSignIn.expSave')}
            </button>
            {value ? (
              <button type="button" className={SECONDARY} disabled={busy} onClick={() => void send(null)}>
                {t('adminSignIn.expClear')}
              </button>
            ) : null}
            <button type="button" className={SECONDARY} onClick={() => setOpen(false)}>
              {t('adminSignIn.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="mt-1 text-accent underline" onClick={() => setOpen(true)}>
          {value ? t('adminSignIn.expChange') : t('adminSignIn.expEnter')}
        </button>
      )}
      {error ? <Notice tone="bad">{error}</Notice> : null}
    </div>
  );
}

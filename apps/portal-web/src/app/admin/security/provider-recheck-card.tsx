// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { SecretEndField, SecretEndRow, type SecretExpiry } from './secret-expiry-ui';

/** What the server says about one method's provider check (GET /admin/security/oidc/:alias/recheck). */
export interface ProviderRecheckState {
  enabled: boolean;
  limitHours: number | null;
  /** False until an admin chose a limit. */
  limitSaved?: boolean;
  defaultLimitHours: number;
  minLimitHours: number;
  maxLimitHours: number;
  hasClientSecret: boolean;
  /** When the stored copy of the client secret ends, as an admin entered it, or null. */
  secretExpiry?: SecretExpiry | null;
  forcedByOperator: 'off' | null;
  people: Record<string, number>;
  capturedPeople?: number;
  keyOwnersWithoutToken?: number;
  lastGoodAnswerAt: string | null;
  lastAttemptAt: string | null;
  /** What the provider last said when it was not a plain yes (status, error word, AADSTS number), or null. */
  lastProblem?: string | null;
  lastProblemAt?: string | null;
  problemPeople?: number;
}

const field = 'mt-1 block w-full rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0';

/** How long ago, in plain words. Pure so it can be tested. */
export function ago(iso: string | null, now: number): { minutes: number } | null {
  if (iso === null) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return { minutes: Math.max(0, Math.round((now - t) / 60_000)) };
}

/** Minutes as the largest sensible unit: minutes under two hours, then hours, then days. */
export function agoUnit(minutes: number): { key: 'rcAgoMin' | 'rcAgoHours' | 'rcAgoDays'; n: number } {
  if (minutes < 120) return { key: 'rcAgoMin', n: minutes };
  if (minutes < 48 * 60) return { key: 'rcAgoHours', n: Math.round(minutes / 60) };
  return { key: 'rcAgoDays', n: Math.round(minutes / 1440) };
}

/** `ok` when recent, `amber` after 15 minutes, `red` after an hour, judged on the last good answer. */
export function healthOf(state: ProviderRecheckState, now: number): 'ok' | 'amber' | 'red' | 'none' {
  if (!state.enabled) return 'none';
  const last = ago(state.lastGoodAnswerAt, now);
  // Switched on and tried, but the provider never gave a good answer: that is broken, not neutral.
  if (last === null) return state.lastAttemptAt !== null ? 'red' : 'none';
  const base = last.minutes >= 60 ? 'red' : last.minutes >= 15 ? 'amber' : 'ok';
  // Someone recently got a good answer but others are getting problems: not healthy.
  return base === 'ok' && (state.problemPeople ?? 0) > 0 ? 'amber' : base;
}

/**
 * The "Keep checking with the provider" card of one sign-in method's page. It owns its own fetch and save so the
 * page that shows it only passes the method's alias.
 */
export function ProviderRecheckCard({ alias, initial }: { alias: string; initial?: ProviderRecheckState }) {
  const t = useT();
  const base = `/api/portal/admin/security/oidc/${encodeURIComponent(alias)}/recheck`;
  const [state, setState] = useState<ProviderRecheckState | null>(initial ?? null);
  const [enabled, setEnabled] = useState(initial?.enabled ?? false);
  const [secret, setSecret] = useState('');
  const [secretEnds, setSecretEnds] = useState('');
  const [changeSecret, setChangeSecret] = useState(false);
  const [noLimit, setNoLimit] = useState(initial ? initial.limitHours === null : false);
  const [hours, setHours] = useState(String(initial?.limitHours ?? 72));
  const [limitTouched, setLimitTouched] = useState(false);
  const [clearTokens, setClearTokens] = useState(false);
  const [storageWarn, setStorageWarn] = useState(false);
  const [deleteWarn, setDeleteWarn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function adopt(s: ProviderRecheckState): void {
    setState(s);
    setEnabled(s.enabled);
    setNoLimit(s.limitHours === null);
    setHours(String(s.limitHours ?? s.defaultLimitHours));
    setLimitTouched(false);
  }

  useEffect(() => {
    if (initial) return;
    let live = true;
    void fetch(base)
      .then((r) => (r.ok ? (r.json() as Promise<ProviderRecheckState>) : null))
      .then((j) => {
        if (live && j) adopt(j);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [base]);

  if (state === null) return null;
  const needSecret = !state.hasClientSecret || changeSecret;
  const health = healthOf(state, Date.now());
  const last = ago(state.lastGoodAnswerAt, Date.now());
  const forced = state.forcedByOperator;

  async function save(): Promise<void> {
    setBusy(true);
    setMessage(null);
    // Leave the limit out unless the admin changed it, so the default is not turned into a choice.
    const body: Record<string, unknown> = { enabled };
    if (limitTouched || state?.limitSaved === true) body.limitHours = noLimit ? null : Number.parseInt(hours, 10);
    if (secret.trim() !== '') {
      body.clientSecret = secret.trim();
      if (secretEnds !== '') body.clientSecretExpiresOn = secretEnds;
    }
    if (!enabled && state?.enabled === true && clearTokens) body.clearStoredTokens = true;
    const res = await fetch(base, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);
    setBusy(false);
    if (res?.ok) {
      const out = (await res.json()) as ProviderRecheckState & { tokenStorageStillOn?: boolean; deletedTokens?: number; deleteFailed?: boolean };
      adopt(out);
      setStorageWarn(out.tokenStorageStillOn === true);
      setDeleteWarn(out.deleteFailed === true);
      setSecret('');
      setSecretEnds('');
      setChangeSecret(false);
      // The box stays ticked when the delete failed, so saving again tries it again.
      setClearTokens(out.deleteFailed === true);
      setMessage({
        ok: true,
        text:
          out.deletedTokens !== undefined
            ? `${t('adminSecurity.rcSaved')} ${t('adminSecurity.rcDeleted', { n: out.deletedTokens })}`
            : t('adminSecurity.rcSaved'),
      });
      return;
    }
    const j = res ? ((await res.json().catch(() => null)) as { message?: string } | null) : null;
    setMessage({ ok: false, text: j?.message ?? t('adminSecurity.rcErr') });
  }

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="text-sm font-semibold text-ink-0">{t('adminSecurity.rcTitle')}</h3>
      <p className="mt-1 text-sm text-ink-1">{t('adminSecurity.rcIntro')}</p>
      {forced ? (
        <p className="mt-2 text-sm text-ink-1">
          {t('adminSecurity.rcForcedOff')}
        </p>
      ) : null}
      <label className="mt-3 flex items-center gap-2 text-sm text-ink-0">
        <input
          type="checkbox"
          checked={enabled}
          disabled={forced !== null}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        {t('adminSecurity.rcSwitch')}
      </label>

      {needSecret ? (
        <>
        <label className="mt-3 block text-sm text-ink-0">
          {t('adminSecurity.rcSecretLabel')}
          <input
            className={field}
            type="password"
            autoComplete="off"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          <span className="mt-1 block text-xs text-muted">{t('adminSecurity.rcSecretNeeded')}</span>
        </label>
        {secret.trim() !== '' ? <SecretEndField value={secretEnds} onChange={setSecretEnds} hint={t('adminSignIn.expRenew')} /> : null}
        </>
      ) : (
        <>
          <p className="mt-3 text-sm text-ink-1">
            {t('adminSecurity.rcSecretSaved')}{' '}
            <button type="button" className="underline" onClick={() => setChangeSecret(true)}>
              {t('adminSecurity.rcSecretChange')}
            </button>
          </p>
          <SecretEndRow
            url={`${base.replace(/\/recheck$/, '')}/secret-expiry`}
            kind="check"
            value={state.secretExpiry ?? null}
            onChanged={(n) => setState((cur) => (cur ? { ...cur, secretExpiry: n } : cur))}
          />
        </>
      )}
      <p className="mt-2 text-xs text-muted">{t('adminSecurity.rcStoredNote')}</p>
      {state.enabled && !enabled ? (
        <label className="mt-2 flex items-center gap-2 text-sm text-ink-0">
          <input type="checkbox" checked={clearTokens} onChange={(e) => setClearTokens(e.target.checked)} />
          {t('adminSecurity.rcClearTokens')}
        </label>
      ) : null}

      <details className="mt-3">
        <summary className="cursor-pointer text-sm text-ink-0">{t('adminSecurity.rcAdvanced')}</summary>
        <label className="mt-2 block text-sm text-ink-0">
          {t('adminSecurity.rcLimitLabel')}
          <input
            className={field}
            type="number"
            min={state.minLimitHours}
            max={state.maxLimitHours}
            disabled={noLimit}
            value={hours}
            onChange={(e) => {
              setLimitTouched(true);
              setHours(e.target.value);
            }}
          />
          <span className="mt-1 block text-xs text-muted">{t('adminSecurity.rcLimitHelp')}</span>
        </label>
        <label className="mt-2 flex items-center gap-2 text-sm text-ink-0">
          <input
            type="checkbox"
            checked={noLimit}
            onChange={(e) => {
              setLimitTouched(true);
              setNoLimit(e.target.checked);
            }}
          />
          {t('adminSecurity.rcNoLimit')}
        </label>
      </details>

      <p
        className={`mt-3 text-sm ${health === 'red' ? 'text-danger' : health === 'amber' ? 'text-warn' : 'text-ink-1'}`}
        role="status"
      >
        {last === null
          ? t('adminSecurity.rcNeverChecked')
          : t('adminSecurity.rcLastChecked', { when: t(`adminSecurity.${agoUnit(last.minutes).key}`, { n: agoUnit(last.minutes).n }) })}
        {health === 'amber' ? ` ${t('adminSecurity.rcAmber')}` : health === 'red' ? ` ${t('adminSecurity.rcRed')}` : ''}
      </p>
      {health === 'red' && last === null ? (
        <p className="mt-1 text-sm text-danger" role="alert">
          {t('adminSecurity.rcNeverWorked')}
        </p>
      ) : null}
      {state.enabled && state.lastProblem ? (
        <p className="mt-1 text-xs text-ink-1" role="status">
          {t('adminSecurity.rcLastAnswer', { answer: state.lastProblem })}
        </p>
      ) : null}
      {(state.people.misconfigured ?? 0) + (state.people.held ?? 0) > 0 ? (
        <p className="mt-1 text-sm text-danger" role="alert">
          {t('adminSecurity.rcMisconfigured')}
        </p>
      ) : null}
      {typeof state.capturedPeople === 'number' ? (
        <p className="mt-1 text-xs text-muted">{t('adminSecurity.rcCaptured', { n: state.capturedPeople })}</p>
      ) : null}
      {(state.keyOwnersWithoutToken ?? 0) > 0 ? (
        <p className="mt-1 text-xs text-warn">{t('adminSecurity.rcKeyOwners', { n: state.keyOwnersWithoutToken ?? 0 })}</p>
      ) : null}
      <p className="mt-2 text-xs text-muted">{t('adminSecurity.rcPhoneWarn')}</p>
      <p className="mt-1 text-xs text-muted">{t('adminSecurity.rcReenable')}</p>
      {Object.keys(state.people).length > 0 ? (
        <p className="mt-1 text-xs text-muted">
          {t('adminSecurity.rcPeople', {
            ok: state.people.ok ?? 0,
            signin: (state.people.revoked ?? 0) + (state.people.reauth ?? 0),
            off: state.people.off ?? 0,
          })}
        </p>
      ) : null}

      <button
        type="button"
        disabled={busy}
        onClick={() => void save()}
        className="mt-3 rounded-md bg-ink-0 px-4 py-2 text-sm text-surface-0 disabled:opacity-50"
      >
        {t('adminSecurity.rcSave')}
      </button>
      {deleteWarn ? (
        <p className="mt-2 text-sm text-danger" role="alert">
          {t('adminSecurity.rcDeleteFailed')}
        </p>
      ) : null}
      {storageWarn ? (
        <p className="mt-2 text-sm text-danger" role="alert">
          {t('adminSecurity.rcStorageStillOn')}
        </p>
      ) : null}
      {message ? (
        <p className={`mt-2 text-sm ${message.ok ? 'text-ink-1' : 'text-danger'}`} role="status">
          {message.text}
        </p>
      ) : null}
    </section>
  );
}

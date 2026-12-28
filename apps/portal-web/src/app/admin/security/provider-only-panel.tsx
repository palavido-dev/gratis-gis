// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';

/** What Admin > Sign-in knows about the "provider sign-in only" switch. */
export type ProviderOnlyState =
  | { available: false }
  | {
      available: true;
      enabled: boolean;
      alias: string | null;
      lockedByOperator: boolean;
      breakGlassUsername: string | null;
      emergencyCandidates?: string[];
      emergencyNoLongerValid?: string | null;
      emergencyMissing?: boolean;
      emergencyCheckFailed?: boolean;
      allowedIps: string[];
      forcedOff?: boolean;
      credentials?: { apiKeys: number; connections: number } | null;
    };

/**
 * Require everyone to sign in through one sign-in method. The server
 * refuses to turn it on unless that cannot lock the admin out, and its
 * message is shown as is.
 */
export function ProviderOnlyPanel({
  initial,
  providers,
}: {
  initial: ProviderOnlyState;
  providers: Array<{ alias: string; displayName: string; enabled: boolean }>;
}) {
  const t = useT();
  const [state, setState] = useState(initial);
  const [alias, setAlias] = useState(initial.available && initial.alias ? initial.alias : '');
  // A saved emergency admin that no longer qualifies is shown as a warning,
  // not preselected, so what is on screen is what gets saved.
  const [breakGlass, setBreakGlass] = useState(
    initial.available && !initial.emergencyNoLongerValid ? (initial.breakGlassUsername ?? '') : '',
  );
  const [ips, setIps] = useState(initial.available ? initial.allowedIps.join('\n') : '');
  const [busy, setBusy] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [unlinked, setUnlinked] = useState<{
    count: number;
    names: string[];
    checked: number;
    partial: boolean;
  } | null>(null);

  // Before it goes on, show who has not yet signed in through the method.
  useEffect(() => {
    setUnlinked(null);
    if (alias === '') return;
    let live = true;
    void fetch(`/api/portal/admin/security/provider-only/unlinked/${encodeURIComponent(alias)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (live && j) setUnlinked(j);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [alias]);
  const [error, setError] = useState<string | null>(null);

  if (!state.available) return null;
  const usable = providers.filter((p) => p.enabled);
  const field = 'mt-1 w-full rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0';

  async function save(enabled: boolean) {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/portal/admin/security/provider-only', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        enabled
          ? {
              enabled: true,
              alias,
              breakGlassUsername: breakGlass.trim() === '' ? null : breakGlass.trim(),
              allowedIps: ips
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : { enabled: false },
      ),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      const body = (await res?.json().catch(() => null)) as { message?: unknown } | null;
      const message = typeof body?.message === 'string' ? body.message : null;
      setError(message ?? t('adminSecurity.poErr'));
      return;
    }
    setState((await res.json()) as ProviderOnlyState);
  }

  async function revokeAll() {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/portal/admin/security/provider-only/revoke-credentials', { method: 'POST' }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      setError(t('adminSecurity.poErr'));
      return;
    }
    setState((await res.json()) as ProviderOnlyState);
    setRevoked(true);
  }

  const on = state.enabled;
  const name = usable.find((p) => p.alias === state.alias)?.displayName ?? state.alias ?? '';

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h2 className="text-sm font-semibold text-ink-0">{t('adminSecurity.poTitle')}</h2>
      <p className="mt-1 text-sm text-ink-1">{t('adminSecurity.poIntro')}</p>
      <p className="mt-2 text-sm font-medium text-ink-0">
        {on ? t('adminSecurity.poOnNow', { name }) : t('adminSecurity.poOffNow')}
      </p>
      {on && state.emergencyNoLongerValid ? (
        <p role="alert" className="mt-2 text-sm text-ink-0">
          {t('adminSecurity.poBreakGlassStale', { name: state.emergencyNoLongerValid })}
        </p>
      ) : null}
      {on && state.emergencyMissing ? (
        <p role="alert" className="mt-2 text-sm text-ink-0">
          {t('adminSecurity.poBreakGlassMissing')}
        </p>
      ) : null}
      {state.lockedByOperator ? (
        <p className="mt-2 text-sm text-ink-1">
          {state.forcedOff ? t('adminSecurity.poLockedOff') : t('adminSecurity.poLocked')}
        </p>
      ) : usable.length === 0 && !on ? (
        <p className="mt-2 text-sm text-ink-1">{t('adminSecurity.poNoMethods')}</p>
      ) : (
        <>
          {!on ? (
            <div className="mt-3 space-y-3">
              <label className="block text-sm text-ink-0">
                {t('adminSecurity.poChoose')}
                <select className={field} value={alias} onChange={(e) => setAlias(e.target.value)}>
                  <option value="">{t('adminSecurity.poPick')}</option>
                  {usable.map((p) => (
                    <option key={p.alias} value={p.alias}>
                      {p.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm text-ink-0">
                {t('adminSecurity.poBreakGlass')}
                <select
                  className={field}
                  value={breakGlass}
                  onChange={(e) => setBreakGlass(e.target.value)}
                >
                  <option value="">{t('adminSecurity.poBreakGlassNone')}</option>
                  {(state.emergencyCheckFailed && state.breakGlassUsername && !(state.emergencyCandidates ?? []).includes(state.breakGlassUsername)
                    ? [state.breakGlassUsername, ...(state.emergencyCandidates ?? [])]
                    : (state.emergencyCandidates ?? [])
                  ).map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-xs text-muted">{t('adminSecurity.poBreakGlassHelp')}</span>
                {state.emergencyNoLongerValid ? (
                  <span role="alert" className="mt-1 block text-xs text-ink-0">
                    {t('adminSecurity.poBreakGlassStale', { name: state.emergencyNoLongerValid })}
                  </span>
                ) : null}
                {state.emergencyCheckFailed ? (
                  <span role="alert" className="mt-1 block text-xs text-ink-0">
                    {t('adminSecurity.poBreakGlassCheckFailed')}
                  </span>
                ) : null}
                {!state.emergencyCheckFailed && (state.emergencyCandidates ?? []).length === 0 ? (
                  <span className="mt-1 block text-xs text-ink-0">{t('adminSecurity.poBreakGlassNobody')}</span>
                ) : null}
                {breakGlass === '' && !state.emergencyCheckFailed ? (
                  <span className="mt-1 block text-xs text-ink-0">{t('adminSecurity.poBreakGlassNoneWarn')}</span>
                ) : null}
              </label>
              {breakGlass.trim() !== '' ? (
                <label className="block text-sm text-ink-0">
                  {t('adminSecurity.poIps')}
                  <textarea className={field} rows={3} value={ips} onChange={(e) => setIps(e.target.value)} />
                  <span className="mt-1 block text-xs text-muted">{t('adminSecurity.poIpsHelp')}</span>
                </label>
              ) : null}
            </div>
          ) : null}
          {!on && unlinked ? (
            <p className="mt-3 text-sm text-ink-1">
              {(() => {
                // The emergency admin keeps signing in with a password, so
                // it is never one of the people who would be refused.
                const kept = breakGlass !== '' && unlinked.names.includes(breakGlass);
                const names = unlinked.names.filter((n) => n !== breakGlass);
                const count = unlinked.count - (kept ? 1 : 0);
                const checked = unlinked.checked - (kept ? 1 : 0);
                return (
                  <>
                    {count === 0
                      ? t('adminSecurity.poUnlinkedNone')
                      : t('adminSecurity.poUnlinked', { count, checked, names: names.join(', ') })}
                    {unlinked.partial ? ` ${t('adminSecurity.poUnlinkedMore')}` : ''}
                    {kept ? ` ${t('adminSecurity.poUnlinkedKept', { name: breakGlass })}` : ''}
                  </>
                );
              })()}
            </p>
          ) : null}
          <button
            type="button"
            disabled={busy || (!on && alias === '')}
            onClick={() => void save(!on)}
            className="mt-3 rounded-md bg-ink-0 px-4 py-2 text-sm text-surface-0 disabled:opacity-50"
          >
            {on ? t('adminSecurity.poTurnOff') : t('adminSecurity.poTurnOn')}
          </button>
        </>
      )}
      {on && state.credentials ? (
        <div className="mt-3 text-sm text-ink-1">
          <p>
            {t('adminSecurity.poCredentials', {
              keys: state.credentials.apiKeys,
              connections: state.credentials.connections,
            })}
          </p>
          {state.credentials.apiKeys + state.credentials.connections > 0 ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void revokeAll()}
              className="mt-2 rounded-md border border-border px-3 py-1.5 text-sm text-ink-0 disabled:opacity-50"
            >
              {t('adminSecurity.poRevoke')}
            </button>
          ) : null}
          {revoked ? <p className="mt-2">{t('adminSecurity.poRevoked')}</p> : null}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-ink-0">
          {error}
        </p>
      ) : null}
    </section>
  );
}

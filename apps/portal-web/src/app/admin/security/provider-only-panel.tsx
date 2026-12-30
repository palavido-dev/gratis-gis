// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { CopyField, FIELD, Labeled, Notice, PRIMARY, SECONDARY } from './sign-in-ui';

/** Split an address list the way people type it: commas, spaces or new lines. */
export function splitAddresses(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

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
      /** The requirement is on and no emergency admin is named. */
      emergencyMissing?: boolean;
      emergencyCheckFailed?: boolean;
      allowedIps: string[];
      forcedOff?: boolean;
      credentials?: { apiKeys: number; connections: number } | null;
    };

interface Unlinked {
  count: number;
  names: string[];
  checked: number;
  partial: boolean;
}

function Check({ state, title, children }: { state: 'ok' | 'bad' | 'todo' | 'wait'; title: string; children?: ReactNode }) {
  // Red is for a real problem. Something that is simply not done yet is a neutral to-do.
  const mark = state === 'ok' ? '✓' : state === 'bad' ? '!' : state === 'todo' ? '' : '…';
  const cls =
    state === 'ok'
      ? 'bg-green-700 text-white'
      : state === 'bad'
        ? 'bg-red-700 text-white'
        : 'border-2 border-ink-1 bg-surface-0 text-ink-1';
  return (
    <li className="flex gap-3 border-b border-border py-2 last:border-0">
      <span aria-hidden="true" className={`mt-0.5 grid h-5 w-5 flex-none place-items-center rounded-full text-xs ${cls}`}>
        {mark}
      </span>
      <div className="text-sm">
        <b className="text-ink-0">{title}</b>
        <span className="sr-only">{state === 'ok' ? ' (done)' : ' (not done)'}</span>
        {children ? <div className="mt-0.5 text-ink-1">{children}</div> : null}
      </div>
    </li>
  );
}

/**
 * Step 4: require everyone to sign in through one method. A live
 * checklist says what still blocks it, before the button is pressed:
 * the method works, you are signed in through it right now, and an
 * emergency admin is chosen. It lists who will be refused, and how to
 * get back in if it goes wrong.
 */
export function ProviderOnlyPanel({
  initial,
  providers,
  signedInVia,
  tested,
}: {
  initial: ProviderOnlyState;
  providers: Array<{ alias: string; displayName: string; enabled: boolean; anyTenant?: string | null }>;
  signedInVia: string | null;
  tested: Record<string, boolean>;
}) {
  const t = useT();
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);
  const [state, setState] = useState(initial);
  const usable = providers.filter((p) => p.enabled);
  const [alias, setAlias] = useState(
    initial.available && initial.alias ? initial.alias : usable.length === 1 ? (usable[0]?.alias ?? '') : '',
  );
  const [breakGlass, setBreakGlass] = useState(
    initial.available && !initial.emergencyNoLongerValid ? (initial.breakGlassUsername ?? '') : '',
  );
  const [ips, setIps] = useState(initial.available ? initial.allowedIps.join('\n') : '');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [revoked, setRevoked] = useState(false);
  // null while loading; 'failed' when the list could not be read (never treated as nobody).
  const [unlinked, setUnlinked] = useState<Unlinked | 'failed' | null>(null);
  const [recheck, setRecheck] = useState(0);
  const confirmRef = useRef<HTMLParagraphElement>(null);
  const turnOnRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
    else if (wasConfirming.current) turnOnRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUnlinked(null);
    if (alias === '') return;
    let live = true;
    void fetch(`/api/portal/admin/security/provider-only/unlinked/${encodeURIComponent(alias)}`)
      .then((r) => (r.ok ? (r.json() as Promise<Unlinked>) : null))
      .then((j) => {
        if (live) setUnlinked(j ?? 'failed');
      })
      .catch(() => live && setUnlinked('failed'));
    return () => {
      live = false;
    };
  }, [alias, recheck]);

  if (!state.available) return null;
  const s = state;
  const chosenName = usable.find((p) => p.alias === alias)?.displayName ?? '';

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
              allowedIps: splitAddresses(ips),
            }
          : { enabled: false },
      ),
    }).catch(() => null);
    setBusy(false);
    setConfirming(false);
    if (!res || !res.ok) {
      const body = (await res?.json().catch(() => null)) as { message?: unknown } | null;
      setError(typeof body?.message === 'string' ? body.message : t('adminSignIn.reqErr'));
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
      setError(t('adminSignIn.reqErr'));
      return;
    }
    setState((await res.json()) as ProviderOnlyState);
    setRevoked(true);
  }

  if (s.lockedByOperator) {
    return <Notice>{s.forcedOff ? t('adminSignIn.reqLockedOff') : t('adminSignIn.reqLocked')}</Notice>;
  }

  if (s.enabled) {
    return (
      <div>
        <Notice tone="ok">
          {t('adminSignIn.reqOnBody')}
        </Notice>
        {s.emergencyNoLongerValid ? (
          <Notice tone="bad">{t('adminSecurity.poBreakGlassStale', { name: s.emergencyNoLongerValid })}</Notice>
        ) : null}
        {s.emergencyMissing ? <Notice tone="bad">{t('adminSecurity.poBreakGlassMissing')}</Notice> : null}
        <div className="mt-3 text-sm text-ink-1">
          <p>{t('adminSignIn.reqBackIn')}</p>
          {s.allowedIps.length > 0 ? <p className="mt-1">{t('adminSignIn.reqBackInIps', { ips: s.allowedIps.join(', ') })}</p> : null}
          <div className="mt-2 max-w-md">
            <CopyField value={`${origin}/signin?local=1`} label={t('adminSignIn.reqEmergencyPath')} />
          </div>
        </div>
        {s.credentials ? (
          <div className="mt-3 text-sm text-ink-1">
            <p>{t('adminSignIn.reqCredentials', {
                keys: t('adminSignIn.reqKeysCount', { count: s.credentials.apiKeys }),
                connections: t('adminSignIn.reqConnectionsCount', { count: s.credentials.connections }),
              })}</p>
            {s.credentials.apiKeys + s.credentials.connections > 0 ? (
              <button type="button" disabled={busy} className={`${SECONDARY} mt-2`} onClick={() => void revokeAll()}>
                {t('adminSignIn.reqRevoke')}
              </button>
            ) : null}
            {revoked ? <p className="mt-2">{t('adminSignIn.reqRevoked')}</p> : null}
          </div>
        ) : null}
        <button type="button" disabled={busy} className={`${SECONDARY} mt-4`} onClick={() => void save(false)}>
          {t('adminSignIn.reqTurnOff')}
        </button>
        {error ? <Notice tone="bad">{error}</Notice> : null}
      </div>
    );
  }

  if (usable.length === 0) return <p className="text-sm text-ink-1">{t('adminSignIn.reqNeedMethod')}</p>;

  // A method that lets any Microsoft account in cannot be required, however well it signs people in.
  const badTenant = usable.find((p) => p.alias === alias)?.anyTenant ? true : false;
  const works = alias !== '' && (tested[alias] ?? false) && !badTenant;
  const signedIn = alias !== '' && signedInVia === alias && works;
  const candidates = s.emergencyCandidates ?? [];
  const emergencyOk = breakGlass !== '';
  const list = typeof unlinked === 'object' && unlinked !== null ? unlinked : null;
  const kept = emergencyOk && (list?.names ?? []).includes(breakGlass);
  const refused = (list?.names ?? []).filter((n) => n !== breakGlass);
  const refusedCount = (list?.count ?? 0) - (kept ? 1 : 0);
  // The list holds at most 50 names. When it is cut short the emergency admin may be one of the rest.
  const maybeKept = emergencyOk && !kept && list !== null && list.count > list.names.length;
  // Never turn this on without knowing who it will lock out.
  const canTurnOn = alias !== '' && works && signedIn && emergencyOk && list !== null;
  const why =
    alias === ''
      ? t('adminSignIn.reqWhyPick')
      : !works
        ? badTenant
          ? t('adminSignIn.reqCheckWorksTenant')
          : t('adminSignIn.reqWhyTest')
        : !signedIn
          ? t('adminSignIn.reqWhySignIn', { name: chosenName })
          : !emergencyOk
            ? t('adminSignIn.reqWhyEmergency')
            : list === null
              ? t('adminSignIn.reqWhyAffected')
              : '';

  return (
    <div>
      <p className="text-sm text-ink-1">{t('adminSignIn.reqIntro', { name: chosenName || t('adminSignIn.reqThisMethod') })}</p>
      {!signedIn ? (
        <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.reqSignInNote', { name: chosenName || t('adminSignIn.reqThisMethod') })}</p>
      ) : null}
      {usable.length > 1 ? (
        <Labeled label={t('adminSignIn.reqChoose')}>
          <select className={FIELD} value={alias} onChange={(e) => setAlias(e.target.value)}>
            <option value="">{t('adminSignIn.reqPick')}</option>
            {usable.map((p) => (
              <option key={p.alias} value={p.alias}>
                {p.displayName}
              </option>
            ))}
          </select>
        </Labeled>
      ) : null}

      <h3 className="mt-4 text-sm font-semibold text-ink-0">{t('adminSignIn.reqBefore')}</h3>
      <ul className="mt-1">
        <Check state={works ? 'ok' : 'todo'} title={t('adminSignIn.reqCheckWorks', { name: chosenName || t('adminSignIn.reqThisMethod') })}>
          {works ? t('adminSignIn.reqCheckWorksYes') : badTenant ? t('adminSignIn.reqCheckWorksTenant') : t('adminSignIn.reqCheckWorksNo')}
        </Check>
        <Check state={signedIn ? 'ok' : 'todo'} title={t('adminSignIn.reqCheckSignedIn', { name: chosenName || t('adminSignIn.reqThisMethod') })}>
          {signedIn ? t('adminSignIn.reqYes') : t('adminSignIn.reqCheckSignedInNo')}
        </Check>
        <Check
          state={emergencyOk ? 'ok' : s.emergencyNoLongerValid || s.emergencyCheckFailed ? 'bad' : 'todo'}
          title={t('adminSignIn.reqCheckEmergency')}
        >
          <span>{t('adminSignIn.reqCheckEmergencyHelp')}</span>
          <select className={FIELD} value={breakGlass} onChange={(e) => setBreakGlass(e.target.value)} aria-label={t('adminSignIn.reqEmergencyPick')}>
            <option value="">{t('adminSignIn.reqEmergencyPick')}</option>
            {(s.emergencyCheckFailed && s.breakGlassUsername && !candidates.includes(s.breakGlassUsername)
              ? [s.breakGlassUsername, ...candidates]
              : candidates
            ).map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
          {s.emergencyNoLongerValid ? <span role="alert" className="mt-1 block">{t('adminSignIn.reqEmergencyStale', { name: s.emergencyNoLongerValid })}</span> : null}
          {s.emergencyCheckFailed ? <span role="alert" className="mt-1 block">{t('adminSignIn.reqEmergencyFailed')}</span> : null}
          {!s.emergencyCheckFailed && candidates.length === 0 ? <span className="mt-1 block">{t('adminSignIn.reqEmergencyNobody')}</span> : null}
        </Check>
      </ul>

      {alias !== '' ? (
        <>
          <h3 className="mt-4 text-sm font-semibold text-ink-0">{t('adminSignIn.reqAffected')}</h3>
          {unlinked === 'failed' ? (
            <Notice tone="bad">
              {t('adminSignIn.reqAffectedFailed')}{' '}
              <button
                type="button"
                className="text-accent underline"
                onClick={() => {
                  setUnlinked(null);
                  setRecheck((n) => n + 1);
                }}
              >
                {t('adminSignIn.reqAffectedRetry')}
              </button>
            </Notice>
          ) : list === null ? (
            <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.reqAffectedLoading')}</p>
          ) : (
            <Notice tone={refusedCount > 0 ? 'warn' : 'ok'}>
              {refusedCount <= 0
                ? t('adminSignIn.reqAffectedNone', { name: chosenName })
                : t('adminSignIn.reqAffectedSome', { count: refusedCount, name: chosenName, names: refused.join(', ') })}
              {refusedCount > refused.length && refused.length > 0
                ? ` ${t('adminSignIn.reqAffectedAndMore', { count: refusedCount - refused.length })}`
                : ''}
              {list.partial ? ` ${t('adminSignIn.reqAffectedMore')}` : ''}
              {kept ? ` ${t('adminSignIn.reqAffectedKept', { user: breakGlass })}` : ''}
              {maybeKept ? ` ${t('adminSignIn.reqAffectedMaybeKept', { user: breakGlass })}` : ''}
            </Notice>
          )}
        </>
      ) : null}

      <h3 className="mt-4 text-sm font-semibold text-ink-0">{t('adminSignIn.reqWrongTitle')}</h3>
      <p className="mt-1 text-sm text-ink-1">
        {t('adminSignIn.reqWrongBody')}
        {splitAddresses(ips).length > 0 && breakGlass !== '' ? ` ${t('adminSignIn.reqWrongIps')}` : ''}
      </p>

      {breakGlass !== '' ? (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm text-accent">{t('adminSignIn.advanced')}</summary>
          <Labeled label={t('adminSignIn.reqIps')} hint={t('adminSignIn.reqIpsHelp')}>
            <textarea className={FIELD} rows={3} value={ips} onChange={(e) => setIps(e.target.value)} />
          </Labeled>
        </details>
      ) : null}

      {confirming ? (
        <div className="mt-4 rounded-md border border-border bg-surface-1 p-3">
          <p ref={confirmRef} tabIndex={-1} className="text-sm font-medium text-ink-0">{t('adminSignIn.reqConfirmTitle', { name: chosenName })}</p>
          <ul className="mt-1 list-disc pl-5 text-sm text-ink-1">
            <li>{t('adminSignIn.reqConfirmA')}</li>
            <li>{t('adminSignIn.reqConfirmB', { count: refusedCount })}</li>
            <li>{t('adminSignIn.reqConfirmC', { user: breakGlass })}</li>
            <li>{t('adminSignIn.reqConfirmD')}</li>
          </ul>
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={busy} className={PRIMARY} onClick={() => void save(true)}>
              {t('adminSignIn.reqConfirmYes', { name: chosenName })}
            </button>
            <button type="button" className={SECONDARY} onClick={() => setConfirming(false)}>
              {t('adminSignIn.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <p className="mt-4 flex flex-wrap items-center gap-3">
          <button ref={turnOnRef} type="button" disabled={busy || !canTurnOn} className={PRIMARY} onClick={() => setConfirming(true)}>
            {t('adminSignIn.reqTurnOn')}
          </button>
          {!canTurnOn && why ? <span className="text-sm text-ink-1">{why}</span> : null}
        </p>
      )}
      {error ? <Notice tone="bad">{error}</Notice> : null}
    </div>
  );
}

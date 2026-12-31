// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { Badge, CopyField, DANGER, FIELD, Notice, PRIMARY, Row, SECONDARY, useFocusOnMount } from './sign-in-ui';
import { SamlReplace } from './saml-replace';
import { SamlLimitsCard } from './saml-limits';
import { SamlCertificatesCard } from './saml-certificates';
import { samlIdentifyLabelKey, samlSignOutActive, samlCheckKey, samlDefaultPreset, samlNextKey, samlCheckTone, samlServiceProvider, type SamlCheck, type SamlSignOutView, type SamlPresetChoice, type SamlRemovalImpact } from './saml-ui';

/**
 * One SAML method: what the portal checked against what it kept when the method was added, the three values
 * for the provider's identity team, replacing the provider's metadata, and removal. Settings come from the
 * provider's metadata, and new metadata replaces them without removing the method.
 */
export function SamlDetail({
  alias,
  displayName,
  issuer,
  required,
  signedInVia,
  linkedCount,
  onBack,
  onRemoved,
}: {
  alias: string;
  displayName: string;
  issuer: string;
  required: boolean;
  signedInVia: string | null;
  linkedCount: number | null;
  onBack: () => void;
  onRemoved: () => void;
}) {
  const t = useT();
  const heading = useFocusOnMount<HTMLHeadingElement>();
  const [check, setCheck] = useState<SamlCheck | null | undefined>(undefined);
  const [preset, setPreset] = useState<SamlPresetChoice>('other');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [replacedWarnings, setReplacedWarnings] = useState<string[] | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  // The replace went through but signing people out failed, stopped partway or is not available.
  const [signOutError, setSignOutError] = useState(false);
  // Signing people out is not offered on this install, so trying again cannot help.
  const [signOutUnavailable, setSignOutUnavailable] = useState(false);

  async function signOutAgain() {
    setSigningOut(true);
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/sign-out-all`, { method: 'PUT' }).catch(() => null);
    setSigningOut(false);
    setSignOutError(!res?.ok);
    if (res?.ok) void load();
  }
  const [typed, setTyped] = useState('');
  const [impact, setImpact] = useState<SamlRemovalImpact | null | undefined>(undefined);
  const [understood, setUnderstood] = useState(false);
  const typedRef = useRef<HTMLInputElement>(null);
  // Without the portal's public address the values would have no host, and must not be given to anyone.
  const sp = issuer.trim() === '' ? null : samlServiceProvider(issuer, alias, check?.spEntityId);

  async function pollSignOut() {
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/sign-out`).catch(() => null);
    if (!res || !res.ok) return;
    const j = (await res.json().catch(() => null)) as { signOut?: SamlSignOutView | null } | null;
    if (j === null) return;
    setCheck((c) => (c && c.certWatch ? { ...c, certWatch: { ...c.certWatch, signOut: j.signOut ?? null } } : c));
  }

  async function load() {
    const res = await fetch('/api/portal/admin/security/saml/check').catch(() => null);
    if (!res || !res.ok) {
      setCheck(null);
      return;
    }
    const j = (await res.json().catch(() => null)) as { methods?: SamlCheck[] } | null;
    const found = j?.methods?.find((m) => m.alias === alias) ?? null;
    setCheck(found);
    if (found) setPreset(samlDefaultPreset(found));
  }
  useEffect(() => {
    void load();
  }, [alias]);
  // While the background sign-out has work left, look again every few seconds so the count moves.
  const signOutActive = samlSignOutActive(check?.certWatch);
  useEffect(() => {
    if (!signOutActive) return;
    // A light read of the sign-out row only, never the whole check (which asks Keycloak several things each time).
    const timer = setInterval(() => void pollSignOut(), 5000);
    return () => clearInterval(timer);
  }, [signOutActive, alias]);
  useEffect(() => {
    if (!removing) return;
    typedRef.current?.focus();
    let live = true;
    // A slow or stalled count must never hold removal back: after about 10 seconds the count is "unknown".
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10_000);
    void fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/removal-impact`, { signal: ctl.signal })
      .then((r) => (r.ok ? (r.json() as Promise<SamlRemovalImpact>) : null))
      .then((j) => live && setImpact(j))
      .catch(() => live && setImpact(null))
      .finally(() => clearTimeout(timer));
    return () => {
      live = false;
      clearTimeout(timer);
      ctl.abort();
    };
  }, [removing, alias]);
  const stuck = impact?.stuck ?? null;
  // Many people locked out, or not knowing how many: a second confirmation is needed. Removal itself is never
  // blocked, because a provider that must go right now has to be removable.
  const needsAck = impact === null || impact?.stuck === null || (typeof stuck === 'number' && stuck > 0);

  async function pin() {
    if (!check?.entityId) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/pin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entityId: check.entityId, preset: check.preset ?? preset }),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      const j = (await res?.json().catch(() => null)) as { message?: unknown } | null;
      setError(typeof j?.message === 'string' ? j.message : t('adminSignIn.samlErrPin'));
      return;
    }
    await load();
  }

  async function remove() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/portal/admin/security/oidc/${encodeURIComponent(alias)}`, { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      const j = (await res?.json().catch(() => null)) as { message?: unknown } | null;
      setError(typeof j?.message === 'string' ? j.message : t('adminSignIn.errRemove'));
      return;
    }
    onRemoved();
  }

  return (
    <div>
      <button type="button" className="text-sm text-accent underline" onClick={onBack}>
        {t('adminSignIn.backToMethods')}
      </button>
      <h3 ref={heading} tabIndex={-1} className="mt-2 flex items-center gap-2 text-base font-semibold text-ink-0 outline-none focus:outline-none">
        {displayName} <Badge>{t('adminSignIn.samlBadge')}</Badge>
      </h3>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlDetailIntro')}</p>
      <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.samlTransientHelp')}</p>

      {check === undefined ? <p className="mt-3 text-sm text-ink-1">{t('adminSignIn.samlChecking')}</p> : null}
      {check === null ? <Notice tone="warn">{t('adminSignIn.samlCheckFailed')}</Notice> : null}
      {check ? (
        <Notice tone={samlCheckTone(check.state)}>
          {t(samlCheckKey(check.state), { problems: check.problems.join('; ') })}
          {samlNextKey(check.state) ? <p className="mt-2">{t(samlNextKey(check.state)!)}</p> : null}
          {check.state === 'not_pinned' && check.problems.length > 1 ? (
            <p className="mt-2">{t('adminSignIn.samlNotPinnedProblems', { problems: check.problems.slice(1).join('; ') })}</p>
          ) : null}
          {check.state === 'not_pinned' && check.entityId ? (
            <div className="mt-2">
              <Row label={t('adminSignIn.samlProviderId')} value={check.entityId} mono />
              <label className="mt-2 block text-xs text-ink-1">
                {t('adminSignIn.samlPresetLabel')}
                <select className={FIELD} value={preset} onChange={(e) => setPreset(e.target.value as SamlPresetChoice)}>
                  <option value="other">{t('adminSignIn.samlPresetOther')}</option>
                  <option value="entra">{t('adminSignIn.samlPresetEntra')}</option>
                </select>
              </label>
              <button type="button" className={`${PRIMARY} mt-2`} disabled={busy} onClick={() => void pin()}>
                {t('adminSignIn.samlPinButton')}
              </button>
            </div>
          ) : null}
        </Notice>
      ) : null}
      {check?.authTimeMissing === true ? <Notice tone="bad">{t('adminSignIn.samlNoAuthTime')}</Notice> : null}
      {check?.aliasClaimMissing === true ? <Notice tone="bad">{t('adminSignIn.samlNoAliasClaim')}</Notice> : null}
      {error ? <Notice tone="bad">{error}</Notice> : null}
      {check && check.state !== 'missing_method' ? (
        <section className="mt-4 rounded-md border border-border p-4">
          <h3 className="text-sm font-medium text-ink-0">{t('adminSignIn.samlIdentifyTitle')}</h3>
          <p className="mt-1 text-sm text-ink-0">
            {check.identifyAttribute
              ? t('adminSignIn.samlIdentifyBy', { name: samlIdentifyLabelKey(check.identifyAttribute) ? t(samlIdentifyLabelKey(check.identifyAttribute)!) : check.identifyAttribute })
              : t('adminSignIn.samlIdentifyByNameId')}
          </p>
          <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.samlIdentifyLocked')}</p>
        </section>
      ) : null}
      {check?.certificates && check.state !== 'missing_method' ? (
        <SamlCertificatesCard alias={alias} certificates={check.certificates} watch={check.certWatch} onTrusted={() => { setCheck(undefined); void load(); }} />
      ) : null}
      {check?.limits && check.state !== 'missing_method' ? (
        <SamlLimitsCard alias={alias} limits={check.limits} onSaved={(limits) => setCheck({ ...check, limits })} />
      ) : null}

      {check?.certWatch?.signOut ? (
        <Notice
          tone={check.certWatch.signOut.state === 'done' ? ((check.certWatch.signOut.failed ?? 0) > 0 || check.certWatch.signOut.error ? 'bad' : 'ok') : 'warn'}
        >
          {check.certWatch.signOut.state === 'waiting' ? <p>{t('adminSignIn.samlSignOutWaiting')}</p> : null}
          {check.certWatch.signOut.state === 'running' ? (
            <p>{t('adminSignIn.samlSignOutRunning', { done: check.certWatch.signOut.done ?? 0, total: check.certWatch.signOut.total ?? 0 })}</p>
          ) : null}
          {check.certWatch.signOut.state === 'stalled' ? (
            <p>{t('adminSignIn.samlSignOutStalled', { done: check.certWatch.signOut.done ?? 0, total: check.certWatch.signOut.total ?? 0 })}</p>
          ) : null}
          {check.certWatch.signOut.state === 'done' ? (
            <>
              {check.certWatch.signOut.error === 'stopped' ? (
                <p className="font-medium">{t('adminSignIn.samlSignOutStopped')}</p>
              ) : (
                <p>{t('adminSignIn.samlReplaceSignedOut', { n: Math.max(0, (check.certWatch.signOut.total ?? 0) - (check.certWatch.signOut.failed ?? 0)) })}</p>
              )}
              {check.certWatch.signOut.error === 'lookup' ? <p className="mt-1 font-medium">{t('adminSignIn.samlSignOutLookup')}</p> : null}
              {(check.certWatch.signOut.failed ?? 0) > 0 ? (
                <p className="mt-1 font-medium">{t('adminSignIn.samlReplaceSignOutFailed', { n: check.certWatch.signOut.failed ?? 0 })}</p>
              ) : null}
              {(check.certWatch.signOut.failed ?? 0) > 0 || check.certWatch.signOut.error ? (
                <p className="mt-1">
                  <button type="button" className="underline" disabled={signingOut} onClick={() => void signOutAgain()}>
                    {signingOut ? t('adminSignIn.samlReplaceBusy') : t('adminSignIn.samlReplaceTryAgain')}
                  </button>
                </p>
              ) : null}
            </>
          ) : null}
        </Notice>
      ) : null}
      {replacedWarnings !== null ? (
        <Notice tone={signOutError ? 'bad' : replacedWarnings.length > 0 ? 'warn' : 'ok'}>
          {t('adminSignIn.samlReplaceDone')}
          {signOutError && signOutUnavailable ? (
            <p className="mt-1 font-medium">{t('adminSignIn.samlReplaceSignOutUnavailable')}</p>
          ) : null}
          {signOutError && !signOutUnavailable ? (
            <p className="mt-1 font-medium">
              {t('adminSignIn.samlReplaceSignOutError')}{' '}
              <button type="button" className="underline" disabled={signingOut} onClick={() => void signOutAgain()}>
                {signingOut ? t('adminSignIn.samlReplaceBusy') : t('adminSignIn.samlReplaceTryAgain')}
              </button>
            </p>
          ) : null}
          {replacedWarnings.map((w) => (
            <p key={w} className="mt-1">
              {w}
            </p>
          ))}
        </Notice>
      ) : null}
      {check && check.state !== 'missing_method' ? (
        replacing ? (
          <SamlReplace
            alias={alias}
            onCancel={() => setReplacing(false)}
            onDone={(w, err, unavailable) => {
              setSignOutError(err);
              setSignOutUnavailable(unavailable);
              setReplacing(false);
              setReplacedWarnings(w);
              setCheck(undefined);
              void load();
            }}
          />
        ) : (
          <button type="button" className={`${SECONDARY} mt-3`} onClick={() => setReplacing(true)}>
            {t('adminSignIn.samlReplaceButton')}
          </button>
        )
      ) : null}

      <div className="mt-4 rounded-md border border-border bg-surface-1 p-3">
        <p className="text-sm font-medium text-ink-0">{t('adminSignIn.samlGiveTitle')}</p>
        {sp ? (
          <div className="mt-2 space-y-2">
            <CopyField label={t('adminSignIn.samlAcsLabel')} value={sp.acs} />
            <CopyField label={t('adminSignIn.samlEntityLabel')} value={sp.entityId} />
            <CopyField label={t('adminSignIn.samlMetaLabel')} value={sp.metadata} />
          </div>
        ) : (
          <div className="mt-2">
            <Notice tone="bad">{t('adminSignIn.redirectMissing')}</Notice>
          </div>
        )}
      </div>

      <h4 className="mt-8 text-sm font-semibold text-ink-0">{t('adminSignIn.removeTitle')}</h4>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.removeBody', { name: displayName })}</p>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlRemoveEffect')}</p>
      {linkedCount !== null && linkedCount > 0 ? <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.removeLinked', { count: linkedCount })}</p> : null}
      {signedInVia === alias ? <p className="mt-1 text-sm font-medium text-ink-0">{t('adminSignIn.removeYours')}</p> : null}
      {required ? (
        <p className="mt-2 text-sm text-ink-1">{t('adminSignIn.removeBlocked')}</p>
      ) : removing ? (
        <div className="mt-2 rounded-md border border-red-300 p-3">
          <p className="text-sm text-ink-0">{t('adminSignIn.removeType', { name: displayName })}</p>
          <input ref={typedRef} className={FIELD} value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t('adminSignIn.removeType', { name: displayName })} />
          {impact === undefined ? <p className="mt-2 text-sm text-ink-1">{t('adminSignIn.samlImpactChecking')}</p> : null}
          {impact && impact.stuck !== null && impact.stuck > 0 ? (
            <Notice tone="bad">
              {impact.mailConfigured
                ? t('adminSignIn.samlImpactNoEmail', { count: impact.stuck })
                : t('adminSignIn.samlImpactNoMail', { count: impact.stuck })}
            </Notice>
          ) : null}
          {impact === null || (impact && impact.stuck === null) ? <Notice tone="warn">{t('adminSignIn.samlImpactUnknown')}</Notice> : null}
          {impact && impact.stuck === 0 ? <Notice tone="ok">{t('adminSignIn.samlImpactNone')}</Notice> : null}
          {needsAck ? (
            <label className="mt-2 flex items-center gap-2 text-sm text-ink-0">
              <input type="checkbox" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} />
              {t('adminSignIn.samlUnderstand')}
            </label>
          ) : null}
          <div className="mt-2 flex gap-2">
            <button type="button" className={DANGER} disabled={busy || impact === undefined || (needsAck && !understood) || typed.trim() !== displayName} onClick={() => void remove()}>
              {t('adminSignIn.removeConfirm')}
            </button>
            <button type="button" className={SECONDARY} onClick={() => { setRemoving(false); setTyped(''); }}>
              {t('adminSignIn.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className={`${DANGER} mt-2`} onClick={() => setRemoving(true)}>
          {t('adminSignIn.removeButton', { name: displayName })}
        </button>
      )}
    </div>
  );
}

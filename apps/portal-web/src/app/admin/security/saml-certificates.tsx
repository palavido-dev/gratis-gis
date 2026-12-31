// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { Badge, Notice, PRIMARY, SECONDARY } from './sign-in-ui';
import { samlCertState, samlCertsByEnd, samlCertsTone, samlFingerprintShort, type SamlCertWatch } from './saml-ui';

type Cert = { fingerprint: string; notAfter: string; notBefore?: string };

function day(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * The signing certificates a SAML method trusts, when each ends, and what the daily look at the provider's metadata
 * address found: a new certificate waiting for approval ("Trust it"), one that went missing, a changed provider ID,
 * or an address that stopped answering. Nothing here is trusted without the admin's click.
 */
export function SamlCertificatesCard({
  alias,
  certificates,
  watch,
  onTrusted,
}: {
  alias: string;
  certificates: Cert[];
  watch: SamlCertWatch | undefined;
  onTrusted: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(null);
  const pending = watch?.pending ?? null;
  const tone = samlCertsTone(certificates);

  async function stopTrusting(fingerprint: string) {
    setBusy(true);
    setMsg(null);
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/stop-trusting`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fingerprint }),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      setMsg({ tone: 'bad', text: t('adminSignIn.samlCertStopFailed') });
      return;
    }
    setMsg({ tone: 'ok', text: t('adminSignIn.samlCertStopped') });
    onTrusted();
  }

  async function trust() {
    if (pending === null) return;
    setBusy(true);
    setMsg(null);
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/trust-certificates`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ digest: pending.digest }),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      setMsg({ tone: 'bad', text: t('adminSignIn.samlCertTrustFailed') });
      return;
    }
    setMsg({ tone: 'ok', text: t('adminSignIn.samlCertTrusted') });
    onTrusted();
  }

  return (
    <section className="mt-4 rounded-md border border-border p-4" aria-labelledby={`saml-certs-${alias}`}>
      <h3 id={`saml-certs-${alias}`} className="text-sm font-medium text-ink-0">
        {t('adminSignIn.samlCertsTitle')}
      </h3>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlCertsIntro')}</p>
      {tone === 'bad' ? <Notice tone="bad">{t('adminSignIn.samlCertAllEnded')}</Notice> : null}
      <ul className="mt-3 space-y-2">
        {samlCertsByEnd(certificates).map((c) => {
          const s = samlCertState(c.notAfter, new Date(), c.notBefore);
          return (
            <li key={c.fingerprint} className="flex flex-wrap items-center gap-2 text-sm text-ink-0">
              <code className="break-all text-xs">{samlFingerprintShort(c.fingerprint)}</code>
              <span>{t('adminSignIn.samlCertEnds', { date: day(c.notAfter) })}</span>
              <Badge tone={s.state === 'ok' ? 'ok' : s.state === 'ended' ? 'bad' : s.state === 'later' ? 'plain' : 'warn'}>
                {s.state === 'later' ? t('adminSignIn.samlCertStarts', { date: day(c.notBefore ?? '') }) : s.state === 'ended' ? t('adminSignIn.samlCertEnded') : s.state === 'ok' ? t('adminSignIn.samlCertValid') : t('adminSignIn.samlCertDays', { days: Math.max(s.days, 0) })}
              </Badge>
              {pending?.gone.includes(c.fingerprint) ? (
                <>
                  <span className="text-xs text-ink-1">{t('adminSignIn.samlCertDropped')}</span>
                  <button type="button" className={SECONDARY} disabled={busy || certificates.length < 2} onClick={() => void stopTrusting(c.fingerprint)}>
                    {t('adminSignIn.samlCertStop')}
                  </button>
                </>
              ) : null}
            </li>
          );
        })}
      </ul>

      {pending !== null && pending.entityChanged ? <Notice tone="bad">{t('adminSignIn.samlCertEntityBody')}</Notice> : null}
      {pending !== null && !pending.entityChanged && pending.fresh.length > 0 ? (
        <Notice tone="warn">
          <p className="font-medium">{t('adminSignIn.samlCertNewTitle')}</p>
          <p className="mt-1">{t('adminSignIn.samlCertNewBody')}</p>
          <ul className="mt-2 space-y-1">
            {pending.fresh.map((c) => (
              <li key={c.fingerprint} className="text-xs">
                <code className="break-all">{c.fingerprint}</code> ({c.notBefore && Date.parse(c.notBefore) > Date.now() ? `${t('adminSignIn.samlCertStarts', { date: day(c.notBefore) })}, ` : ''}{t('adminSignIn.samlCertEnds', { date: day(c.notAfter) })})
              </li>
            ))}
          </ul>
          {pending.gone.length > 0 ? <p className="mt-2">{t('adminSignIn.samlCertAlsoGone', { n: pending.gone.length })}</p> : null}
          <button type="button" className={`${PRIMARY} mt-3`} disabled={busy} onClick={() => void trust()}>
            {busy ? t('adminSignIn.samlCertTrusting') : t('adminSignIn.samlCertTrust')}
          </button>
        </Notice>
      ) : null}
      {pending !== null && !pending.entityChanged && pending.fresh.length === 0 && pending.gone.length > 0 ? (
        <p className="mt-3 text-xs text-ink-1">{t('adminSignIn.samlCertGoneBody', { n: pending.gone.length })}</p>
      ) : null}
      {msg ? <Notice tone={msg.tone}>{msg.text}</Notice> : null}
      {watch?.refused ? <Notice tone="bad">{t('adminSignIn.samlCertRefused', { reason: watch.refused.reason })}</Notice> : null}

      {watch === undefined || !watch.hasAddress ? (
        <p className="mt-3 text-xs text-ink-1">{t('adminSignIn.samlCertNoAddress')}</p>
      ) : watch.unreachableSince ? (
        <Notice tone="warn">{t('adminSignIn.samlCertUnreachable', { date: day(watch.unreachableSince) })}</Notice>
      ) : watch.lastFetchOkAt ? (
        <p className="mt-3 text-xs text-ink-1">{t('adminSignIn.samlCertLastOk', { date: day(watch.lastFetchOkAt) })}</p>
      ) : (
        <p className="mt-3 text-xs text-ink-1">{t('adminSignIn.samlCertNeverRead')}</p>
      )}
    </section>
  );
}

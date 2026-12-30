// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useRef, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { FIELD, Labeled, Notice, PRIMARY, Row, SECONDARY } from './sign-in-ui';
import { samlCertDiff, samlReplaceOutcome, type SamlReplaceOutcome } from './saml-ui';

const MAX_FILE = 1_000_000;

/**
 * Replace a SAML method's provider metadata (a new certificate, or a provider that moved) without removing the
 * method, so nobody has to link their account again. Every replace shows the old and new values side by side first
 * (the provider ID, the sign-on address and the signing certificates) and only changes something when the admin
 * sends back the digest of exactly what was shown. A different provider ID gets stronger wording: whoever runs the
 * provider with the new ID can sign in as the people already linked.
 */
export function SamlReplace({
  alias,
  onDone,
  onCancel,
}: {
  alias: string;
  onDone: (warnings: string[], signedOut: { total: number; failed: number } | null, signOutError: boolean, signOutUnavailable: boolean) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [metaUrl, setMetaUrl] = useState('');
  const [metaXml, setMetaXml] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Extract<SamlReplaceOutcome, { kind: 'confirm' }> | null>(null);
  const [signOut, setSignOut] = useState(false);
  const ready = metaUrl.trim() !== '' || metaXml.trim() !== '';

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_FILE) {
      setError(t('adminSignIn.samlFileTooBig'));
      return;
    }
    setError(null);
    setMetaXml(await file.text());
    setFileName(file.name);
  }

  async function send(acceptDigest?: string) {
    setError(null);
    setBusy(true);
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/metadata`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(metaUrl.trim() !== '' ? { metadataUrl: metaUrl.trim() } : { metadataXml: metaXml }),
        ...(acceptDigest !== undefined ? { acceptDigest, signOutEveryone: signOut } : {}),
      }),
    }).catch(() => null);
    setBusy(false);
    const body: unknown = await res?.json().catch(() => null);
    const out = samlReplaceOutcome(res?.ok ?? false, body);
    if (out.kind === 'confirm') {
      setConfirm(out);
      return;
    }
    if (out.kind === 'done') {
      onDone(out.warnings, out.signedOut, out.signOutError, out.signOutUnavailable);
      return;
    }
    setConfirm(null);
    setError(out.message ?? t('adminSignIn.samlErrReplace'));
  }

  if (confirm) {
    const certs = samlCertDiff(confirm.current.certificates, confirm.next.certificates);
    const date = (iso: string) => iso.slice(0, 10);
    // The server refuses this before it gets here; if it ever does arrive, there is nothing to confirm.
    const locked = confirm.entityIdChanged && confirm.required;
    return (
      <div className={`mt-4 rounded-md border p-3 ${confirm.entityIdChanged ? 'border-red-300' : 'border-border'}`}>
        <p className="text-sm font-semibold text-ink-0">{t('adminSignIn.samlReplaceCompareTitle')}</p>
        <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlReplaceCompareIntro')}</p>
        {confirm.entityIdChanged ? (
          <div className="mt-2 rounded-md border border-red-300 p-2">
            <p className="text-sm font-semibold text-ink-0">{t('adminSignIn.samlReplaceIdTitle')}</p>
            <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlReplaceIdBody')}</p>
          </div>
        ) : null}
        <p className="mt-3 text-xs font-medium text-ink-1">{t('adminSignIn.samlReplaceWhatId')}</p>
        {confirm.current.entityId === confirm.next.entityId ? (
          <Row label={t('adminSignIn.samlReplaceNoChange')} value={confirm.next.entityId} mono />
        ) : (
          <>
            <Row label={t('adminSignIn.samlReplaceNow')} value={confirm.current.entityId} mono />
            <Row label={t('adminSignIn.samlReplaceNew')} value={confirm.next.entityId} mono />
          </>
        )}
        <p className="mt-4 text-xs font-medium text-ink-1">{t('adminSignIn.samlReplaceWhatSignOn')}</p>
        {confirm.current.signOnUrl === confirm.next.signOnUrl ? (
          <Row label={t('adminSignIn.samlReplaceNoChange')} value={confirm.next.signOnUrl} mono />
        ) : (
          <>
            <Row label={t('adminSignIn.samlReplaceNow')} value={confirm.current.signOnUrl} mono />
            <Row label={t('adminSignIn.samlReplaceNew')} value={confirm.next.signOnUrl} mono />
          </>
        )}
        <p className="mt-4 text-xs font-medium text-ink-1">{t('adminSignIn.samlReplaceWhatCerts')}</p>
        <ul className="mt-1 space-y-2">
          {certs.next.map((c) => (
            <li key={c.fingerprint} className="text-sm text-ink-0">
              <span className={`mr-2 rounded px-1.5 py-0.5 text-xs ${c.isNew ? 'bg-amber-100 text-amber-900' : 'bg-surface-2 text-ink-1'}`}>
                {c.isNew ? t('adminSignIn.samlReplaceCertNew') : t('adminSignIn.samlReplaceCertSame')}
              </span>
              <span className="break-all font-mono text-xs">{c.fingerprint}</span>
              <span className="ml-2 text-xs text-ink-1">
                {t('adminSignIn.samlReplaceCertEnds')} {date(c.notAfter)}
              </span>
            </li>
          ))}
          {certs.removed.map((c) => (
            <li key={`gone-${c.fingerprint}`} className="text-sm text-ink-0">
              <span className="mr-2 rounded bg-red-100 px-1.5 py-0.5 text-xs text-red-900">{t('adminSignIn.samlReplaceCertGone')}</span>
              <span className="break-all font-mono text-xs">{c.fingerprint}</span>
              <span className="ml-2 text-xs text-ink-1">
                {t('adminSignIn.samlReplaceCertEnds')} {date(c.notAfter)}
              </span>
            </li>
          ))}
        </ul>
        {confirm.warnings.map((w) => (
          <Notice key={w} tone="warn">
            {w}
          </Notice>
        ))}
        {locked ? <Notice tone="bad">{t('adminSignIn.samlReplaceLocked')}</Notice> : confirm.required ? <Notice tone="warn">{t('adminSignIn.samlReplaceRequired')}</Notice> : null}
        <label className="mt-3 flex items-start gap-2 text-sm text-ink-0">
          <input type="checkbox" className="mt-1" checked={signOut} onChange={(e) => setSignOut(e.target.checked)} />
          <span>
            {t('adminSignIn.samlReplaceSignOut')}
            <span className="block text-xs text-ink-1">{t('adminSignIn.samlReplaceSignOutHint')}</span>
          </span>
        </label>
        {error ? <Notice tone="bad">{error}</Notice> : null}
        <div className="mt-3 flex gap-2">
          {locked ? null : (
            <button type="button" className={PRIMARY} disabled={busy} onClick={() => void send(confirm.digest)}>
              {busy ? t('adminSignIn.samlReplaceBusy') : confirm.entityIdChanged ? t('adminSignIn.samlReplaceIdAccept') : t('adminSignIn.samlReplaceConfirm')}
            </button>
          )}
          <button type="button" className={SECONDARY} disabled={busy} onClick={() => setConfirm(null)}>
            {t('adminSignIn.samlReplaceBack')}
          </button>
          <button type="button" className={SECONDARY} disabled={busy} onClick={onCancel}>
            {t('adminSignIn.cancel')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-4 rounded-md border border-border p-3">
      <h4 className="text-sm font-semibold text-ink-0">{t('adminSignIn.samlReplaceTitle')}</h4>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlReplaceIntro')}</p>
      <Labeled label={t('adminSignIn.samlMetaUrlLabel')} hint={t('adminSignIn.samlMetaUrlHint')}>
        <input className={FIELD} value={metaUrl} onChange={(e) => setMetaUrl(e.target.value)} placeholder="https://" />
      </Labeled>
      <Labeled label={t('adminSignIn.samlMetaXmlLabel')} hint={t('adminSignIn.samlMetaXmlHint')}>
        <textarea
          className={`${FIELD} h-28 font-mono text-xs ${drag ? 'border-accent' : ''}`}
          value={metaXml}
          onChange={(e) => {
            setMetaXml(e.target.value);
            setFileName(null);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDrag(true);
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            void readFile(e.dataTransfer.files[0]);
          }}
          disabled={metaUrl.trim() !== ''}
        />
      </Labeled>
      <div className="mt-2 flex items-center gap-3">
        <input ref={fileInput} type="file" accept=".xml,text/xml,application/xml" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => void readFile(e.target.files?.[0])} />
        <button type="button" className={SECONDARY} disabled={metaUrl.trim() !== ''} onClick={() => fileInput.current?.click()}>
          {t('adminSignIn.samlFileChoose')}
        </button>
        {fileName ? <span className="text-xs text-ink-1">{fileName}</span> : null}
      </div>
      {error ? <Notice tone="bad">{error}</Notice> : null}
      <div className="mt-4 flex gap-2">
        <button type="button" className={PRIMARY} disabled={busy || !ready} onClick={() => void send()}>
          {busy ? t('adminSignIn.samlReplaceChecking') : t('adminSignIn.samlReplaceApply')}
        </button>
        <button type="button" className={SECONDARY} disabled={busy} onClick={onCancel}>
          {t('adminSignIn.cancel')}
        </button>
      </div>
    </div>
  );
}

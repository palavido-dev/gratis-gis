// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useRef, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { FIELD, Labeled, Notice, PRIMARY, Row, SECONDARY } from './sign-in-ui';
import { samlReplaceOutcome, type SamlReplaceOutcome } from './saml-ui';

const MAX_FILE = 1_000_000;

/**
 * Replace a SAML method's provider metadata (a new certificate, or a provider that moved) without removing the
 * method, so nobody has to link their account again. When the provider's ID is different the admin is shown both
 * IDs and must accept the new one: whoever runs the provider with the new ID can sign in as the people already linked.
 */
export function SamlReplace({
  alias,
  onDone,
  onCancel,
}: {
  alias: string;
  onDone: (warnings: string[]) => void;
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

  async function send(acceptEntityId?: string) {
    setError(null);
    setBusy(true);
    const res = await fetch(`/api/portal/admin/security/saml/${encodeURIComponent(alias)}/metadata`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(metaUrl.trim() !== '' ? { metadataUrl: metaUrl.trim() } : { metadataXml: metaXml }),
        ...(acceptEntityId !== undefined ? { acceptEntityId } : {}),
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
      onDone(out.warnings);
      return;
    }
    setConfirm(null);
    setError(out.message ?? t('adminSignIn.samlErrReplace'));
  }

  if (confirm) {
    return (
      <div className="mt-4 rounded-md border border-red-300 p-3">
        <p className="text-sm font-semibold text-ink-0">{t('adminSignIn.samlReplaceIdTitle')}</p>
        <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlReplaceIdBody')}</p>
        <div className="mt-2 space-y-1">
          <Row label={t('adminSignIn.samlReplaceIdOld')} value={confirm.currentEntityId} mono />
          <Row label={t('adminSignIn.samlReplaceIdNew')} value={confirm.newEntityId} mono />
        </div>
        {confirm.warnings.map((w) => (
          <Notice key={w} tone="warn">
            {w}
          </Notice>
        ))}
        {error ? <Notice tone="bad">{error}</Notice> : null}
        <div className="mt-3 flex gap-2">
          <button type="button" className={PRIMARY} disabled={busy} onClick={() => void send(confirm.newEntityId)}>
            {busy ? t('adminSignIn.samlReplaceBusy') : t('adminSignIn.samlReplaceIdAccept')}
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
          {busy ? t('adminSignIn.samlReplaceBusy') : t('adminSignIn.samlReplaceApply')}
        </button>
        <button type="button" className={SECONDARY} disabled={busy} onClick={onCancel}>
          {t('adminSignIn.cancel')}
        </button>
      </div>
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { CopyField, FIELD, Labeled, Notice, PRIMARY, SECONDARY } from './sign-in-ui';
import { SAML_IDENTIFY_CHOICES, samlIdentifyValue, samlLooksLikeEmail, samlServiceProvider, type SamlIdentifyKey, type SamlPresetChoice } from './saml-ui';
import type { NewProvider } from './provider-add';

const MAX_FILE = 1_000_000;

/**
 * Add a SAML sign-in method. The first card is what the provider's identity team needs from us (the reply
 * address, our ID and our metadata address); then the provider's metadata goes in as an address or as text.
 */
export function SamlAdd({
  issuer,
  onAdded,
  onCancel,
}: {
  issuer: string;
  onAdded: (provider: NewProvider, warnings: string[]) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<SamlPresetChoice>('other');
  const [identify, setIdentify] = useState<SamlIdentifyKey>('nameid');
  const [identifyCustom, setIdentifyCustom] = useState('');
  const [identifySure, setIdentifySure] = useState(false);
  const [metaUrl, setMetaUrl] = useState('');
  const [metaXml, setMetaXml] = useState('');
  const [defaultRole, setDefaultRole] = useState<'viewer' | 'contributor'>('viewer');
  const [domain, setDomain] = useState('');
  // The server keeps the same name for the organization until a method uses it, so the addresses given to
  // an identity team still work when the form is opened again days later.
  const [alias, setAlias] = useState<string | null>(null);
  const [aliasFailed, setAliasFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void fetch('/api/portal/admin/security/saml/next-alias')
      .then((r) => (r.ok ? (r.json() as Promise<{ alias: string }>) : null))
      .then((j) => {
        if (!live) return;
        if (j?.alias) setAlias(j.alias);
        else setAliasFailed(true);
      })
      .catch(() => live && setAliasFailed(true));
    return () => {
      live = false;
    };
  }, []);
  const [fileName, setFileName] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Without the portal's public address the values would have no host, and must not be given to anyone.
  const sp = alias && issuer.trim() !== '' ? samlServiceProvider(issuer, alias) : null;
  const ready = alias !== null && name.trim() !== '' && (metaUrl.trim() !== '' || metaXml.trim() !== '') && samlIdentifyValue(identify, identifyCustom) !== undefined && (identify !== 'other' || identifySure);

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

  const identifyAttribute = samlIdentifyValue(identify, identifyCustom);

  async function add() {
    setError(null);
    setBusy(true);
    const res = await fetch('/api/portal/admin/security/saml', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        alias: alias ?? '',
        displayName: name.trim(),
        preset,
        ...(identifyAttribute ? { identifyAttribute } : {}),
        ...(identify === 'other' ? { identifyAttributeConfirmed: identifySure } : {}),
        ...(metaUrl.trim() !== '' ? { metadataUrl: metaUrl.trim() } : { metadataXml: metaXml }),
        domain: domain.trim() || undefined,
        defaultRole,
      }),
    }).catch(() => null);
    setBusy(false);
    const body = (await res?.json().catch(() => null)) as { message?: unknown; warnings?: unknown } | null;
    if (!res || !res.ok) {
      setError(typeof body?.message === 'string' ? body.message : t('adminSignIn.samlErrAdd'));
      return;
    }
    const warnings = Array.isArray(body?.warnings) ? (body.warnings as unknown[]).filter((w): w is string => typeof w === 'string') : [];
    onAdded({ alias: alias ?? '', displayName: name.trim(), domain: domain.trim().toLowerCase() || null }, warnings);
  }

  return (
    <div>
      <h3 className="text-sm font-semibold text-ink-0">{t('adminSignIn.samlTitle')}</h3>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlIntro')}</p>

      <div className="mt-3 rounded-md border border-border bg-surface-1 p-3">
        <p className="text-sm font-medium text-ink-0">{t('adminSignIn.samlGiveTitle')}</p>
        <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.samlGiveBody')}</p>
        {issuer.trim() === '' ? (
          <div className="mt-2">
            <Notice tone="bad">{t('adminSignIn.redirectMissing')}</Notice>
          </div>
        ) : sp ? (
          <div className="mt-2 space-y-2">
            <CopyField label={t('adminSignIn.samlAcsLabel')} value={sp.acs} />
            <CopyField label={t('adminSignIn.samlEntityLabel')} value={sp.entityId} />
            <CopyField label={t('adminSignIn.samlMetaLabel')} value={sp.metadata} />
          </div>
        ) : (
          <p className="mt-2 text-xs text-ink-1">{aliasFailed ? t('adminSignIn.samlAliasFailed') : alias !== null && issuer.trim() === '' ? t('adminSignIn.samlNoIssuer') : t('adminSignIn.samlChecking')}</p>
        )}
      </div>

      <Labeled label={t('adminSignIn.nameLabel')} hint={t('adminSignIn.samlNameHint')}>
        <input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} />
      </Labeled>
      <Labeled label={t('adminSignIn.samlPresetLabel')} hint={t('adminSignIn.samlPresetHint')}>
        <select className={FIELD} value={preset} onChange={(e) => setPreset(e.target.value as SamlPresetChoice)}>
          <option value="other">{t('adminSignIn.samlPresetOther')}</option>
          <option value="entra">{t('adminSignIn.samlPresetEntra')}</option>
        </select>
      </Labeled>
      <Labeled label={t('adminSignIn.samlIdentifyLabel')} hint={t('adminSignIn.samlIdentifyHint')}>
        <select className={FIELD} value={identify} onChange={(e) => setIdentify(e.target.value as SamlIdentifyKey)}>
          {SAML_IDENTIFY_CHOICES.map((c) => (
            <option key={c.key} value={c.key}>
              {t(c.label)}
            </option>
          ))}
        </select>
        {identify === 'eduPersonPrincipalName' ? <Notice tone="warn">{t('adminSignIn.samlIdentifyEppnWarn')}</Notice> : null}
        {identify === 'other' ? (
          <>
            <input className={FIELD} value={identifyCustom} onChange={(e) => setIdentifyCustom(e.target.value)} placeholder="urn:oid:..." aria-label={t('adminSignIn.samlIdentifyOtherLabel')} />
            {identifyCustom.trim() !== '' && samlLooksLikeEmail(identifyCustom) ? <Notice tone="bad">{t('adminSignIn.samlIdentifyMailRefused')}</Notice> : null}
            <label className="mt-2 flex items-start gap-2 text-sm text-ink-0">
              <input type="checkbox" className="mt-1" checked={identifySure} onChange={(e) => setIdentifySure(e.target.checked)} />
              <span>{t('adminSignIn.samlIdentifySure')}</span>
            </label>
          </>
        ) : null}
        {identify !== 'nameid' ? <p className="mt-2 text-xs text-ink-1">{t('adminSignIn.samlIdentifyRules')}</p> : null}
      </Labeled>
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
      <Labeled label={t('adminSignIn.newPeopleLabel')} hint={t('adminSignIn.samlNewPeopleHint')}>
        <select className={FIELD} value={defaultRole} onChange={(e) => setDefaultRole(e.target.value as 'viewer' | 'contributor')}>
          <option value="viewer">{t('adminSignIn.roleViewerLong')}</option>
          <option value="contributor">{t('adminSignIn.roleContributorLong')}</option>
        </select>
      </Labeled>
      <details className="mt-4">
        <summary className="cursor-pointer text-sm text-accent">{t('adminSignIn.advanced')}</summary>
        <Labeled label={t('adminSignIn.domainLabel')} hint={t('adminSignIn.domainHint')}>
          <input className={FIELD} value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="example.org" />
        </Labeled>
      </details>

      {error ? <Notice tone="bad">{error}</Notice> : null}
      <div className="mt-5 flex gap-2">
        <button type="button" className={PRIMARY} disabled={busy || !ready} onClick={() => void add()}>
          {busy ? t('adminSignIn.adding') : name.trim() ? t('adminSignIn.addButton', { name: name.trim() }) : t('adminSignIn.samlAddGeneric')}
        </button>
        <button type="button" className={SECONDARY} onClick={onCancel}>
          {t('adminSignIn.cancel')}
        </button>
      </div>
    </div>
  );
}

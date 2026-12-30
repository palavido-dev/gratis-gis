// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { CopyField, FIELD, Labeled, Notice, PRIMARY, SECONDARY } from './sign-in-ui';
import { samlServiceProvider, type SamlPresetChoice } from './saml-ui';
import type { NewProvider } from './provider-add';

function aliasFrom(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return /^[a-z]/.test(slug) ? slug : 'saml';
}

/**
 * Add a SAML sign-in method. The first card is what the provider's identity team needs from us (the reply
 * address, our ID and our metadata address); then the provider's metadata goes in as an address or as text.
 */
export function SamlAdd({
  issuer,
  takenAliases,
  onAdded,
  onCancel,
}: {
  issuer: string;
  takenAliases: string[];
  onAdded: (provider: NewProvider, warnings: string[]) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<SamlPresetChoice>('other');
  const [metaUrl, setMetaUrl] = useState('');
  const [metaXml, setMetaXml] = useState('');
  const [defaultRole, setDefaultRole] = useState<'viewer' | 'contributor'>('viewer');
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const base = aliasFrom(name);
  let alias = base;
  for (let i = 2; takenAliases.includes(alias); i++) alias = `${base.slice(0, 36)}-${i}`;
  const sp = samlServiceProvider(issuer, alias);
  const ready = name.trim() !== '' && (metaUrl.trim() !== '' || metaXml.trim() !== '');

  async function add() {
    setError(null);
    setBusy(true);
    const res = await fetch('/api/portal/admin/security/saml', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        alias,
        displayName: name.trim(),
        preset,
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
    onAdded({ alias, displayName: name.trim(), domain: domain.trim().toLowerCase() || null }, warnings);
  }

  return (
    <div>
      <h3 className="text-sm font-semibold text-ink-0">{t('adminSignIn.samlTitle')}</h3>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.samlIntro')}</p>

      <div className="mt-3 rounded-md border border-border bg-surface-1 p-3">
        <p className="text-sm font-medium text-ink-0">{t('adminSignIn.samlGiveTitle')}</p>
        <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.samlGiveBody')}</p>
        <div className="mt-2 space-y-2">
          <CopyField label={t('adminSignIn.samlAcsLabel')} value={sp.acs} />
          <CopyField label={t('adminSignIn.samlEntityLabel')} value={sp.entityId} />
          <CopyField label={t('adminSignIn.samlMetaLabel')} value={sp.metadata} />
        </div>
      </div>

      <Labeled label={t('adminSignIn.nameLabel')} hint={t('adminSignIn.nameHint')}>
        <input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} />
      </Labeled>
      <Labeled label={t('adminSignIn.samlPresetLabel')} hint={t('adminSignIn.samlPresetHint')}>
        <select className={FIELD} value={preset} onChange={(e) => setPreset(e.target.value as SamlPresetChoice)}>
          <option value="other">{t('adminSignIn.samlPresetOther')}</option>
          <option value="entra">{t('adminSignIn.samlPresetEntra')}</option>
        </select>
      </Labeled>
      <Labeled label={t('adminSignIn.samlMetaUrlLabel')} hint={t('adminSignIn.samlMetaUrlHint')}>
        <input className={FIELD} value={metaUrl} onChange={(e) => setMetaUrl(e.target.value)} placeholder="https://" />
      </Labeled>
      <Labeled label={t('adminSignIn.samlMetaXmlLabel')}>
        <textarea className={`${FIELD} h-28 font-mono text-xs`} value={metaXml} onChange={(e) => setMetaXml(e.target.value)} disabled={metaUrl.trim() !== ''} />
      </Labeled>
      <Labeled label={t('adminSignIn.newPeopleLabel')} hint={t('adminSignIn.newPeopleHint')}>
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
          {busy ? t('adminSignIn.adding') : t('adminSignIn.addButton', { name: name.trim() || '…' })}
        </button>
        <button type="button" className={SECONDARY} onClick={onCancel}>
          {t('adminSignIn.cancel')}
        </button>
      </div>
    </div>
  );
}

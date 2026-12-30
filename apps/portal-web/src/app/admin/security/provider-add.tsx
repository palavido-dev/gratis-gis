// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { SecretEndField } from './secret-expiry-ui';
import { CopyField, FIELD, Labeled, Notice, PRIMARY, SECONDARY, redirectAddress } from './sign-in-ui';

export type ProviderKind = 'entra' | 'oidc';

export interface NewProvider {
  alias: string;
  displayName: string;
  domain: string | null;
}

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_NAME = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i;
/** A client secret ID. The secret itself (its Value) never looks like this. */
const SECRET_ID = TENANT_ID;
const ANY_TENANT = new Set(['common', 'organizations', 'consumers']);

/** A short name made from the display name, valid as an alias. */
function aliasFrom(name: string, fallback: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return /^[a-z]/.test(slug) ? slug : fallback;
}

/**
 * Add a sign-in method. Microsoft Entra asks for three things (directory
 * ID, application ID, secret) and builds the two addresses itself. Any
 * other OpenID Connect provider asks for a discovery address or the two
 * addresses. The redirect address to give the provider comes first.
 */
export function ProviderAdd({
  kind,
  issuer,
  takenAliases,
  onAdded,
  onCancel,
}: {
  kind: ProviderKind;
  issuer: string;
  takenAliases: string[];
  onAdded: (provider: NewProvider) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const entra = kind === 'entra';
  const [name, setName] = useState(entra ? 'Microsoft' : '');
  const [aliasEdit, setAliasEdit] = useState<string | null>(null);
  const [tenant, setTenant] = useState('');
  const [discovery, setDiscovery] = useState('');
  const [authUrl, setAuthUrl] = useState('');
  const [tokenUrl, setTokenUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [defaultRole, setDefaultRole] = useState<'viewer' | 'contributor'>('viewer');
  const [domain, setDomain] = useState('');
  const [secretEnds, setSecretEnds] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState(false);

  const baseAlias = aliasFrom(name, entra ? 'microsoft' : 'sso');
  const autoAlias = (() => {
    let a = baseAlias;
    for (let i = 2; takenAliases.includes(a); i++) a = `${baseAlias.slice(0, 36)}-${i}`;
    return a;
  })();
  const alias = (aliasEdit ?? autoAlias).trim().toLowerCase();
  const tenantTrim = tenant.trim();
  const tenantOk = !entra || (TENANT_ID.test(tenantTrim) || TENANT_NAME.test(tenantTrim)) && !ANY_TENANT.has(tenantTrim.toLowerCase());

  async function discover() {
    setError(null);
    setDiscovered(false);
    const res = await fetch('/api/portal/admin/security/oidc/discover', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: discovery.trim() }),
    }).catch(() => null);
    const body = (await res?.json().catch(() => ({}))) as { message?: string; authorizationUrl?: string; tokenUrl?: string } | undefined;
    if (!res || !res.ok || !body?.authorizationUrl || !body.tokenUrl) {
      setError(body?.message || t('adminSignIn.errDiscover'));
      return;
    }
    setAuthUrl(body.authorizationUrl);
    setTokenUrl(body.tokenUrl);
    setDiscovered(true);
  }

  async function add() {
    setError(null);
    if (entra && !tenantOk) {
      setError(t('adminSignIn.errTenant'));
      return;
    }
    // The two IDs are easy to swap or to copy twice, and a secret ID is easy to copy for the secret.
    if (entra && tenantTrim.toLowerCase() === clientId.trim().toLowerCase()) {
      setError(t('adminSignIn.errSameId'));
      return;
    }
    if (entra && SECRET_ID.test(secret.trim())) {
      setError(t('adminSignIn.errSecretId'));
      return;
    }
    setBusy(true);
    const authorizationUrl = entra ? `https://login.microsoftonline.com/${tenantTrim}/oauth2/v2.0/authorize` : authUrl.trim();
    const token = entra ? `https://login.microsoftonline.com/${tenantTrim}/oauth2/v2.0/token` : tokenUrl.trim();
    const res = await fetch('/api/portal/admin/security/oidc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        alias,
        displayName: name.trim(),
        clientId: clientId.trim(),
        clientSecret: secret,
        authorizationUrl,
        tokenUrl: token,
        domain: domain.trim() || undefined,
        defaultRole,
        ...(entra && secretEnds !== '' ? { secretExpiresOn: secretEnds } : {}),
      }),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      const body = (await res?.json().catch(() => null)) as { message?: unknown } | null;
      setError(typeof body?.message === 'string' ? body.message : t('adminSignIn.errAdd'));
      return;
    }
    onAdded({ alias, displayName: name.trim(), domain: domain.trim().toLowerCase() || null });
  }

  const ready =
    name.trim() !== '' &&
    clientId.trim() !== '' &&
    secret !== '' &&
    alias !== '' &&
    (entra ? tenantTrim !== '' : authUrl.trim() !== '' && tokenUrl.trim() !== '');

  return (
    <div>
      <h3 className="text-sm font-semibold text-ink-0">
        {entra ? t('adminSignIn.addEntraTitle') : t('adminSignIn.addOidcTitle')}
      </h3>
      <p className="mt-1 text-sm text-ink-1">{entra ? t('adminSignIn.addEntraIntro') : t('adminSignIn.addOidcIntro')}</p>

      <div className="mt-3 rounded-md border border-border bg-surface-1 p-3">
        <p className="text-sm text-ink-0">
          <b>{t('adminSignIn.addFirst')}</b> {entra ? t('adminSignIn.addFirstEntra') : t('adminSignIn.addFirstOidc')}
        </p>
        <div className="mt-2">
          <CopyField label={t('adminSignIn.redirectLabel')} value={redirectAddress(issuer, alias || '…')} />
        </div>
        {entra ? <p className="mt-2 text-xs text-ink-1">{t('adminSignIn.addEntraSteps')}</p> : null}
      </div>

      <p className="mt-4 text-sm font-medium text-ink-0">{t('adminSignIn.addThen')}</p>
      {entra ? (
        <Labeled label={t('adminSignIn.tenantLabel')} hint={t('adminSignIn.tenantHint')}>
          <input className={FIELD} value={tenant} onChange={(e) => setTenant(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" autoComplete="off" />
        </Labeled>
      ) : (
        <>
          <Labeled label={t('adminSignIn.discoveryLabel')} hint={t('adminSignIn.discoveryHint')}>
            <input className={FIELD} value={discovery} onChange={(e) => setDiscovery(e.target.value)} placeholder="https://login.example.org/realms/main" />
          </Labeled>
          <button type="button" className={`${SECONDARY} mt-2`} disabled={discovery.trim() === ''} onClick={() => void discover()}>
            {t('adminSignIn.discoverButton')}
          </button>
          {discovered ? <Notice tone="ok">{t('adminSignIn.discovered')}</Notice> : null}
          <Labeled label={t('adminSignIn.authUrlLabel')}>
            <input className={FIELD} value={authUrl} onChange={(e) => setAuthUrl(e.target.value)} placeholder="https://" />
          </Labeled>
          <Labeled label={t('adminSignIn.tokenUrlLabel')}>
            <input className={FIELD} value={tokenUrl} onChange={(e) => setTokenUrl(e.target.value)} placeholder="https://" />
          </Labeled>
        </>
      )}
      <Labeled label={entra ? t('adminSignIn.clientIdLabelEntra') : t('adminSignIn.clientIdLabel')} hint={entra ? t('adminSignIn.clientIdHintEntra') : undefined}>
        <input className={FIELD} value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
      </Labeled>
      <Labeled label={t('adminSignIn.secretLabel')} hint={entra ? t('adminSignIn.secretHintEntra') : t('adminSignIn.secretHint')}>
        <input className={FIELD} type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" />
      </Labeled>
      {entra ? <SecretEndField value={secretEnds} onChange={setSecretEnds} /> : null}
      <Labeled label={t('adminSignIn.nameLabel')} hint={t('adminSignIn.nameHint')}>
        <input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} />
      </Labeled>
      <Labeled label={t('adminSignIn.newPeopleLabel')} hint={t('adminSignIn.newPeopleHint')}>
        <select className={FIELD} value={defaultRole} onChange={(e) => setDefaultRole(e.target.value as 'viewer' | 'contributor')}>
          <option value="viewer">{t('adminSignIn.roleViewerLong')}</option>
          <option value="contributor">{t('adminSignIn.roleContributorLong')}</option>
        </select>
      </Labeled>
      <details className="mt-4">
        <summary className="cursor-pointer text-sm text-accent">{t('adminSignIn.advanced')}</summary>
        <Labeled label={t('adminSignIn.aliasLabel')} hint={t('adminSignIn.aliasHint')}>
          <input className={FIELD} value={aliasEdit ?? autoAlias} onChange={(e) => setAliasEdit(e.target.value)} />
        </Labeled>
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

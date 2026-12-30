// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { ProviderRecheckCard } from './provider-recheck-card';
import { SecretEndField, SecretEndRow, type SecretExpiry } from './secret-expiry-ui';
import { CopyField, DANGER, FIELD, Labeled, Notice, PRIMARY, Row, SECONDARY, redirectAddress, useFocusOnMount } from './sign-in-ui';

const ENTRA_URL = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/oauth2\/v2\.0\/(authorize|token)$/;
const NOT_A_TENANT = ['common', 'organizations', 'consumers'];

interface Detail {
  alias: string;
  displayName: string;
  enabled: boolean;
  domain: string | null;
  clientId: string;
  authorizationUrl: string;
  tokenUrl: string;
  defaultRole: 'viewer' | 'contributor';
  secretSet: boolean;
  /** Saved with a Microsoft tenant that lets anyone with a Microsoft account in. */
  anyTenant?: string | null;
  /** When the client secret ends, as an admin entered it, or null. */
  secretExpiry?: SecretExpiry | null;
}

/**
 * One sign-in method after it was added: every setting visible, and
 * editable. The secret is never shown, only replaced. While everyone is
 * required to use the method its client ID and addresses are locked.
 * Removing it sits at the bottom and says what happens to people.
 */
export function ProviderDetail({
  alias,
  issuer,
  required,
  linkedCount,
  signedInVia,
  onBack,
  onChanged,
  onRemoved,
}: {
  alias: string;
  issuer: string;
  /** Everyone must use this method, so identity fields are locked and it cannot be removed. */
  required: boolean;
  /** How many people have signed in with it, when known. */
  linkedCount: number | null;
  /** The method this admin's own session came through. */
  signedInVia: string | null;
  onBack: () => void;
  /** `identityChanged`: the client ID or an address changed, so the method needs testing again. */
  onChanged: (d: { displayName: string; domain: string | null; identityChanged: boolean }) => void;
  onRemoved: () => void;
}) {
  const t = useT();
  const base = `/api/portal/admin/security/oidc/${encodeURIComponent(alias)}`;
  const [saved, setSaved] = useState<Detail | null>(null);
  const [draft, setDraft] = useState<Detail | null>(null);
  const [editing, setEditing] = useState(false);
  const [newSecret, setNewSecret] = useState('');
  const [newSecretEnds, setNewSecretEnds] = useState('');
  const [secretOpen, setSecretOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [typed, setTyped] = useState('');

  const headingRef = useFocusOnMount<HTMLHeadingElement>();
  const removeRef = useRef<HTMLButtonElement>(null);
  const typedRef = useRef<HTMLInputElement>(null);
  const wasRemoving = useRef(false);
  useEffect(() => {
    if (removing) typedRef.current?.focus();
    else if (wasRemoving.current) removeRef.current?.focus();
    wasRemoving.current = removing;
  }, [removing]);

  /** Read what is really saved, for the first view and after a save that failed part way. */
  async function load(): Promise<boolean> {
    const d = await fetch(base)
      .then((r) => (r.ok ? (r.json() as Promise<Detail>) : null))
      .catch(() => null);
    if (!d) return false;
    setSaved(d);
    setDraft(d);
    return true;
  }
  useEffect(() => {
    let live = true;
    void load().then((ok) => live && !ok && setError(t('adminSignIn.errLoadOne')));
    return () => {
      live = false;
    };
  }, [base]);

  if (!saved || !draft) {
    return (
      <div>
        <button type="button" className="text-sm text-accent underline" onClick={onBack}>
          {t('adminSignIn.backToMethods')}
        </button>
        {error ? <Notice tone="bad">{error}</Notice> : <p className="mt-3 text-sm text-ink-1">{t('adminSignIn.loading')}</p>}
      </div>
    );
  }

  const ro = !editing;
  const authMatch = ENTRA_URL.exec(draft.authorizationUrl);
  const tokenMatch = ENTRA_URL.exec(draft.tokenUrl);
  // A Microsoft method has the two addresses a tenant ID makes; show it in Microsoft's own words.
  const entra = authMatch !== null && tokenMatch !== null && authMatch[1] === tokenMatch[1];
  const tenant = entra ? (authMatch![1] ?? '') : '';
  const setTenant = (v: string) =>
    setDraft((d) =>
      d
        ? {
            ...d,
            authorizationUrl: `https://login.microsoftonline.com/${v}/oauth2/v2.0/authorize`,
            tokenUrl: `https://login.microsoftonline.com/${v}/oauth2/v2.0/token`,
          }
        : d,
    );
  const idLocked = required;
  const movesSecret = draft.clientId.trim() !== saved.clientId || draft.tokenUrl.trim() !== saved.tokenUrl;
  const needsSecret = editing && movesSecret;
  const set = <K extends keyof Detail>(k: K, v: Detail[K]) => setDraft((d) => (d ? { ...d, [k]: v } : d));

  async function save() {
    if (!saved || !draft) return;
    if (entra && (NOT_A_TENANT.includes(tenant.trim().toLowerCase()) || tenant.trim() === '')) {
      setError(t('adminSignIn.errTenant'));
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    const body: Record<string, unknown> = {};
    if (draft.displayName.trim() !== saved.displayName) body.displayName = draft.displayName.trim();
    if (draft.clientId.trim() !== saved.clientId) body.clientId = draft.clientId.trim();
    if (draft.authorizationUrl.trim() !== saved.authorizationUrl) body.authorizationUrl = draft.authorizationUrl.trim();
    if (draft.tokenUrl.trim() !== saved.tokenUrl) body.tokenUrl = draft.tokenUrl.trim();
    if ((draft.domain ?? '') !== (saved.domain ?? '')) body.domain = draft.domain ? draft.domain.trim() : null;
    if (draft.defaultRole !== saved.defaultRole) body.defaultRole = draft.defaultRole;
    if (newSecret !== '') {
      body.clientSecret = newSecret;
      // Without an end date the server removes the old one, which belonged to the old secret.
      if (newSecretEnds !== '') body.secretExpiresOn = newSecretEnds;
    }
    const res = await fetch(base, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);
    setBusy(false);
    if (!res || !res.ok) {
      const j = (await res?.json().catch(() => null)) as { message?: unknown } | null;
      setError(typeof j?.message === 'string' ? j.message : t('adminSignIn.errSave'));
      // A failure part way through can leave some of it saved: show what the server holds now.
      void load();
      return;
    }
    const d = (await res.json()) as Detail;
    const identityChanged =
      d.clientId !== saved.clientId || d.authorizationUrl !== saved.authorizationUrl || d.tokenUrl !== saved.tokenUrl;
    setSaved(d);
    setDraft(d);
    setNewSecret('');
    setNewSecretEnds('');
    setSecretOpen(false);
    setEditing(false);
    setMessage(identityChanged ? t('adminSignIn.savedRetest') : t('adminSignIn.savedOne'));
    onChanged({ displayName: d.displayName, domain: d.domain, identityChanged });
  }

  async function remove() {
    setBusy(true);
    setError(null);
    const res = await fetch(base, { method: 'DELETE' }).catch(() => null);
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
      <h3 ref={headingRef} tabIndex={-1} className="mt-2 text-base font-semibold text-ink-0">{saved.displayName}</h3>
      {message ? <Notice tone="ok">{message}</Notice> : null}
      {saved.anyTenant ? <Notice tone="bad">{t('adminSignIn.anyTenantWarn', { tenant: saved.anyTenant })}</Notice> : null}
      {required ? <Notice tone="warn">{t('adminSignIn.lockedNote')}</Notice> : null}

      <div className="mt-3">
        <CopyField label={t('adminSignIn.redirectLabel')} value={redirectAddress(issuer, alias)} />
        <p className="mt-1 text-xs text-ink-1">{t('adminSignIn.redirectKeep')}</p>
      </div>

      {ro ? (
        <dl>
          <Row label={t('adminSignIn.nameLabel')} value={saved.displayName} />
          {entra ? <Row label={t('adminSignIn.tenantLabel')} value={tenant} mono /> : null}
          <Row label={entra ? t('adminSignIn.clientIdLabelEntra') : t('adminSignIn.clientIdLabel')} value={saved.clientId} mono />
          {entra ? null : <Row label={t('adminSignIn.authUrlLabel')} value={saved.authorizationUrl} mono />}
          {entra ? null : <Row label={t('adminSignIn.tokenUrlLabel')} value={saved.tokenUrl} mono />}
          <Row label={t('adminSignIn.domainLabel')} value={saved.domain ?? t('adminSignIn.none')} />
          <Row
            label={t('adminSignIn.newPeopleLabel')}
            value={saved.defaultRole === 'contributor' ? t('adminSignIn.roleContributorLong') : t('adminSignIn.roleViewerLong')}
          />
          <Row label={t('adminSignIn.secretLabel')} value={saved.secretSet ? t('adminSignIn.secretSet') : t('adminSignIn.secretMissing')} />
          {entra ? (
            <SecretEndRow
              url={`${base}/secret-expiry`}
              kind="signin"
              value={saved.secretExpiry ?? null}
              onChanged={(n) => {
                setSaved((d) => (d ? { ...d, secretExpiry: n } : d));
                setDraft((d) => (d ? { ...d, secretExpiry: n } : d));
              }}
            />
          ) : null}
          {entra ? (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm text-accent">{t('adminSignIn.advanced')}</summary>
              <dl>
                <Row label={t('adminSignIn.authUrlLabel')} value={saved.authorizationUrl} mono />
                <Row label={t('adminSignIn.tokenUrlLabel')} value={saved.tokenUrl} mono />
              </dl>
            </details>
          ) : null}
        </dl>
      ) : (
        <>
          <Labeled label={t('adminSignIn.nameLabel')}>
            <input className={FIELD} value={draft.displayName} onChange={(e) => set('displayName', e.target.value)} />
          </Labeled>
          {entra ? (
            <Labeled label={t('adminSignIn.tenantLabel')} hint={t('adminSignIn.tenantHint')}>
              <input className={FIELD} readOnly={idLocked} value={tenant} onChange={(e) => setTenant(e.target.value.trim())} />
            </Labeled>
          ) : null}
          <Labeled label={entra ? t('adminSignIn.clientIdLabelEntra') : t('adminSignIn.clientIdLabel')}>
            <input className={FIELD} readOnly={idLocked} value={draft.clientId} onChange={(e) => set('clientId', e.target.value)} />
          </Labeled>
          {entra ? null : (
            <>
              <Labeled label={t('adminSignIn.authUrlLabel')}>
                <input className={FIELD} readOnly={idLocked} value={draft.authorizationUrl} onChange={(e) => set('authorizationUrl', e.target.value)} />
              </Labeled>
              <Labeled label={t('adminSignIn.tokenUrlLabel')}>
                <input className={FIELD} readOnly={idLocked} value={draft.tokenUrl} onChange={(e) => set('tokenUrl', e.target.value)} />
              </Labeled>
            </>
          )}
          <Labeled label={t('adminSignIn.domainLabel')} hint={t('adminSignIn.domainHint')}>
            <input className={FIELD} value={draft.domain ?? ''} onChange={(e) => set('domain', e.target.value || null)} />
          </Labeled>
          <Labeled label={t('adminSignIn.newPeopleLabel')} hint={t('adminSignIn.newPeopleHint')}>
            <select className={FIELD} value={draft.defaultRole} onChange={(e) => set('defaultRole', e.target.value as 'viewer' | 'contributor')}>
              <option value="viewer">{t('adminSignIn.roleViewerLong')}</option>
              <option value="contributor">{t('adminSignIn.roleContributorLong')}</option>
            </select>
          </Labeled>
          {entra ? (
            <details className="mt-3">
              <summary className="cursor-pointer text-sm text-accent">{t('adminSignIn.advanced')}</summary>
              <Labeled label={t('adminSignIn.authUrlLabel')}>
                <input className={FIELD} readOnly={idLocked} value={draft.authorizationUrl} onChange={(e) => set('authorizationUrl', e.target.value)} />
              </Labeled>
              <Labeled label={t('adminSignIn.tokenUrlLabel')}>
                <input className={FIELD} readOnly={idLocked} value={draft.tokenUrl} onChange={(e) => set('tokenUrl', e.target.value)} />
              </Labeled>
            </details>
          ) : null}
        </>
      )}

      {editing ? (
      <div className="mt-4">
        <span className="block text-sm font-medium text-ink-0">{t('adminSignIn.secretLabel')}</span>
        <p className="mt-0.5 text-xs text-ink-1">{t('adminSignIn.secretNever')}</p>
        <div className="mt-1 flex gap-2">
          <input readOnly className={`${FIELD} mt-0`} value={saved.secretSet ? t('adminSignIn.secretSet') : t('adminSignIn.secretMissing')} aria-label={t('adminSignIn.secretLabel')} />
          <button type="button" className={SECONDARY} onClick={() => setSecretOpen((v) => !v)}>
            {t('adminSignIn.secretReplace')}
          </button>
        </div>
        {secretOpen || needsSecret ? (
          <input
            className={FIELD}
            type="password"
            autoComplete="new-password"
            aria-label={t('adminSignIn.secretNewPlaceholder')}
            placeholder={t('adminSignIn.secretNewPlaceholder')}
            value={newSecret}
            onChange={(e) => setNewSecret(e.target.value)}
          />
        ) : null}
        {entra && (secretOpen || needsSecret) && newSecret !== '' ? (
          <SecretEndField value={newSecretEnds} onChange={setNewSecretEnds} hint={t('adminSignIn.expRenew')} />
        ) : null}
        {needsSecret && newSecret === '' ? <Notice tone="warn">{t('adminSignIn.secretNeeded')}</Notice> : null}
        {movesSecret ? <Notice tone="warn">{t('adminSignIn.idChangeWarn')}</Notice> : null}
      </div>
      ) : null}

      {error ? <Notice tone="bad">{error}</Notice> : null}
      <div className="mt-5 flex gap-2">
        {editing ? (
          <>
            <button type="button" className={PRIMARY} disabled={busy || (needsSecret && newSecret === '')} onClick={() => void save()}>
              {busy ? t('adminSignIn.saving') : t('adminSignIn.saveChanges')}
            </button>
            <button
              type="button"
              className={SECONDARY}
              onClick={() => {
                setDraft(saved);
                setNewSecret('');
                setNewSecretEnds('');
                setSecretOpen(false);
                setEditing(false);
                setError(null);
              }}
            >
              {t('adminSignIn.cancel')}
            </button>
          </>
        ) : (
          <button type="button" className={PRIMARY} onClick={() => { setEditing(true); setMessage(null); }}>
            {t('adminSignIn.editSettings')}
          </button>
        )}
      </div>

      <div className="mt-8">
        <ProviderRecheckCard alias={alias} />
      </div>

      <h4 className="mt-8 text-sm font-semibold text-ink-0">{t('adminSignIn.removeTitle')}</h4>
      <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.removeBody', { name: saved.displayName })}</p>
      {linkedCount !== null && linkedCount > 0 ? <p className="mt-1 text-sm text-ink-1">{t('adminSignIn.removeLinked', { count: linkedCount })}</p> : null}
      {signedInVia === alias ? <p className="mt-1 text-sm font-medium text-ink-0">{t('adminSignIn.removeYours')}</p> : null}
      {required ? (
        <p className="mt-2 text-sm text-ink-1">{t('adminSignIn.removeBlocked')}</p>
      ) : removing ? (
        <div className="mt-2 rounded-md border border-red-300 p-3">
          <p className="text-sm text-ink-0">{t('adminSignIn.removeType', { name: saved.displayName })}</p>
          <input ref={typedRef} className={FIELD} value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t('adminSignIn.removeType', { name: saved.displayName })} />
          <div className="mt-2 flex gap-2">
            <button type="button" className={DANGER} disabled={busy || typed.trim() !== saved.displayName} onClick={() => void remove()}>
              {t('adminSignIn.removeConfirm')}
            </button>
            <button type="button" className={SECONDARY} onClick={() => { setRemoving(false); setTyped(''); }}>
              {t('adminSignIn.cancel')}
            </button>
          </div>
        </div>
      ) : (
        <button ref={removeRef} type="button" className={`${DANGER} mt-2`} onClick={() => setRemoving(true)}>
          {t('adminSignIn.removeButton', { name: saved.displayName })}
        </button>
      )}
    </div>
  );
}

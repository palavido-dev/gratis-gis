// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { GroupMappingEditor, type GroupMapping } from './group-mapping-editor';
import { ProviderOnlyPanel, type ProviderOnlyState } from './provider-only-panel';

export interface SecurityState {
  providers: Array<{
    alias: string;
    displayName: string;
    enabled: boolean;
    domain: string | null;
    groupMapping?: GroupMapping | null;
  }>;
  mfaRequired: boolean;
  providerOnly?: ProviderOnlyState;
}

const EMPTY_FORM = {
  alias: '',
  displayName: '',
  clientId: '',
  clientSecret: '',
  authorizationUrl: '',
  tokenUrl: '',
  domain: '',
  defaultRole: 'viewer',
};

/**
 * Add one OpenID Connect sign-in method and turn authenticator
 * setup on or off. The client secret is sent once and never shown
 * again.
 */
export function SecurityForm({ initial }: { initial: SecurityState }) {
  const t = useT();
  const [state, setState] = useState(initial);
  const [form, setForm] = useState(EMPTY_FORM);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [discoveryUrl, setDiscoveryUrl] = useState('');
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState(false);

  function set<K extends keyof typeof EMPTY_FORM>(key: K, value: string) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  /**
   * Ask the server to read the provider's discovery document and fill
   * in the two addresses. The admin can still edit them afterwards.
   */
  async function discover() {
    setDiscovering(true);
    setDiscovered(false);
    setError(null);
    try {
      const res = await fetch('/api/portal/admin/security/oidc/discover', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: discoveryUrl.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        message?: string;
        authorizationUrl?: string;
        tokenUrl?: string;
      };
      if (!res.ok || !body.authorizationUrl || !body.tokenUrl) {
        setError(body.message || t('adminSecurity.errDiscover'));
        return;
      }
      const { authorizationUrl, tokenUrl } = body;
      setForm((prev) => ({ ...prev, authorizationUrl, tokenUrl }));
      setDiscovered(true);
    } catch {
      setError(t('adminSecurity.errDiscover'));
    } finally {
      setDiscovering(false);
    }
  }

  async function addProvider() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/portal/admin/security/oidc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...form,
          domain: form.domain.trim() || undefined,
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      if (!res.ok) {
        setError(body.message || t('adminSecurity.errAdd'));
        return;
      }
      setState((prev) => ({
        ...prev,
        providers: [
          ...prev.providers,
          {
            alias: form.alias.trim().toLowerCase(),
            displayName: form.displayName.trim(),
            enabled: true,
            domain: form.domain.trim() || null,
          },
        ],
      }));
      setForm(EMPTY_FORM);
    } catch {
      setError(t('adminSecurity.errAdd'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(alias: string) {
    setError(null);
    // A rejected fetch (connection dropped) is reported like a refusal
    // instead of failing silently.
    const res = await fetch(`/api/portal/admin/security/oidc/${encodeURIComponent(alias)}`, {
      method: 'DELETE',
    }).catch(() => null);
    if (!res || !res.ok) {
      setError(t('adminSecurity.errRemove'));
      return;
    }
    setState((prev) => ({
      ...prev,
      providers: prev.providers.filter((provider) => provider.alias !== alias),
    }));
  }

  async function toggleMfa(required: boolean) {
    setError(null);
    const res = await fetch('/api/portal/admin/security/mfa', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ required }),
    }).catch(() => null);
    if (!res || !res.ok) {
      setError(t('adminSecurity.errMfa'));
      return;
    }
    setState((prev) => ({ ...prev, mfaRequired: required }));
  }

  const field =
    'mt-1 w-full rounded-md border border-border bg-surface-0 px-3 py-2 text-sm text-ink-0';

  const oidcFields = [
    ['displayName', 'adminSecurity.fieldDisplayName', 'Microsoft'],
    ['alias', 'adminSecurity.fieldAlias', 'entra'],
    ['clientId', 'adminSecurity.fieldClientId', ''],
    ['authorizationUrl', 'adminSecurity.fieldAuthorizationUrl', 'https://'],
    ['tokenUrl', 'adminSecurity.fieldTokenUrl', 'https://'],
    ['domain', 'adminSecurity.fieldDomain', 'example.org'],
  ] as const;

  return (
    <div className="space-y-8">
      <section className="rounded-md border border-border bg-surface-1 p-4">
        <h2 className="text-sm font-semibold text-ink-0">
          {t('adminSecurity.authenticatorTitle')}
        </h2>
        <p className="mt-1 text-sm text-ink-1">
          {t('adminSecurity.authenticatorIntro')}
        </p>
        <label className="mt-3 flex items-center gap-2 text-sm text-ink-0">
          <input
            type="checkbox"
            checked={state.mfaRequired}
            onChange={(event) => void toggleMfa(event.target.checked)}
          />
          {t('adminSecurity.requireAuthenticator')}
        </label>
      </section>

      {state.providerOnly ? (
        <ProviderOnlyPanel initial={state.providerOnly} providers={state.providers} />
      ) : null}

      <section>
        <h2 className="text-sm font-semibold text-ink-0">
          {t('adminSecurity.methodsTitle')}
        </h2>
        {state.providers.length === 0 ? (
          <p className="mt-2 text-sm text-ink-1">
            {t('adminSecurity.methodsEmpty')}
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {state.providers.map((provider) => (
              <li
                key={provider.alias}
                className="rounded-md border border-border px-3 py-2 text-sm"
              >
                <div className="flex items-center justify-between">
                  <span>
                    {provider.displayName}
                    {provider.domain ? ` · ${provider.domain}` : ''}
                  </span>
                  <button
                    type="button"
                    className="text-accent underline"
                    onClick={() => void remove(provider.alias)}
                  >
                    {t('adminSecurity.remove')}
                  </button>
                </div>
                <GroupMappingEditor
                  alias={provider.alias}
                  initial={provider.groupMapping ?? null}
                  onSaved={(groupMapping) =>
                    setState((prev) => ({
                      ...prev,
                      providers: prev.providers.map((p) =>
                        p.alias === provider.alias ? { ...p, groupMapping } : p,
                      ),
                    }))
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-ink-0">
          {t('adminSecurity.addOidcTitle')}
        </h2>
        <p className="text-sm text-ink-1">{t('adminSecurity.addOidcIntro')}</p>
        <div className="rounded-md border border-border bg-surface-0 p-3">
          <label className="block text-sm text-ink-0">
            {t('adminSecurity.fieldDiscoveryUrl')}
            <input
              className={field}
              value={discoveryUrl}
              placeholder="https://login.example.org/realm"
              onChange={(event) => setDiscoveryUrl(event.target.value)}
            />
          </label>
          <p className="mt-1 text-xs text-ink-1">
            {t('adminSecurity.discoveryHelp')}
          </p>
          <button
            type="button"
            disabled={discovering || !discoveryUrl.trim()}
            onClick={() => void discover()}
            className="mt-2 rounded-md border border-border px-3 py-1.5 text-sm text-ink-0 disabled:opacity-50"
          >
            {discovering
              ? t('adminSecurity.discovering')
              : t('adminSecurity.discover')}
          </button>
          {discovered ? (
            <p role="status" className="mt-2 text-xs text-ink-1">
              {t('adminSecurity.discovered')}
            </p>
          ) : null}
        </div>
        {oidcFields.map(([key, labelKey, placeholder]) => (
          <label key={key} className="block text-sm text-ink-0">
            {t(labelKey)}
            <input
              className={field}
              value={form[key]}
              placeholder={placeholder}
              onChange={(event) => set(key, event.target.value)}
            />
          </label>
        ))}
        <label className="block text-sm text-ink-0">
          {t('adminSecurity.fieldDefaultRole')}
          <select
            className={field}
            value={form.defaultRole}
            onChange={(event) => set('defaultRole', event.target.value)}
          >
            <option value="viewer">{t('adminSecurity.roleViewer')}</option>
            <option value="contributor">{t('adminSecurity.roleContributor')}</option>
          </select>
        </label>
        <label className="block text-sm text-ink-0">
          {t('adminSecurity.fieldClientSecret')}
          <input
            className={field}
            type="password"
            autoComplete="off"
            value={form.clientSecret}
            onChange={(event) => set('clientSecret', event.target.value)}
          />
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() => void addProvider()}
          className="rounded-md bg-accent px-3 py-2 text-sm text-accent-foreground disabled:opacity-50"
        >
          {busy ? t('adminSecurity.adding') : t('adminSecurity.addMethod')}
        </button>
      </section>
      {error ? <p className="text-sm text-ink-0">{error}</p> : null}
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';

import { apiFetch, publicApiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { SecurityForm, type SecurityState } from './security-form';
import { EmbedOriginsForm, EmbedOriginsLoadError } from './embed-origins-form';
import { CustomDomainsForm, type CustomDomain } from './custom-domains-form';

const EMPTY: SecurityState = { providers: [], mfaRequired: false };

/**
 * Organization sign-in settings. Viewers and contributors are
 * sent back to the items list, matching the other admin pages.
 */
export default async function AdminSecurityPage() {
  let me: { orgRole: string };
  try {
    me = await apiFetch<{ orgRole: string }>('/api/users/me');
  } catch {
    redirect('/items');
  }
  if (me.orgRole !== 'admin') redirect('/items');
  const locale = await getServerLocale();

  // The address Keycloak lives at, for the redirect address people give their provider.
  const info = await publicApiFetch<{ issuer?: string }>('/api/portal-info').catch(() => null);
  const issuer = info?.issuer ?? '';
  let state = EMPTY;
  let error: string | null = null;
  // Loaded on its own so a Keycloak outage, which fails the sign-in
  // settings above, does not hide the embed allow-list.
  const embed = await apiFetch<{ origins: string[] }>(
    '/api/admin/security/embed-origins',
  ).catch(() => null);
  // Answers only on a hosted install that gives orgs their own addresses.
  const domains = await apiFetch<{ domains: CustomDomain[] }>(
    '/api/admin/custom-domains',
  ).catch(() => null);
  // The sign-in settings are for the operator organization. Any other
  // admin gets the sections below (own address, embed sites) and no error.
  let operatorOnlyForm = true;
  try {
    state = await apiFetch<SecurityState>('/api/admin/security');
  } catch (err) {
    if ((err as { status?: number }).status === 403) {
      operatorOnlyForm = false;
    } else {
      error =
        err instanceof Error
          ? err.message
          : t('adminSecurity.errLoad', undefined, locale);
    }
  }

  return (
    <div className="w-full max-w-3xl pb-10 pt-4">
      <h1 className="text-xl font-semibold text-ink-0">
        {t('nav.security', undefined, locale)}
      </h1>
      <p className="mt-2 mb-6 text-sm text-ink-1">
        {t('adminSignIn.pageIntro', undefined, locale)}
      </p>
      {error ? (
        <p className="rounded-md border border-border bg-surface-1 px-4 py-3 text-sm text-ink-0">
          {error}
        </p>
      ) : operatorOnlyForm ? (
        <SecurityForm initial={state} issuer={issuer} />
      ) : null}
      {domains ? (
        <div className="mt-8">
          <CustomDomainsForm initial={domains.domains} />
        </div>
      ) : null}
      <div className="mt-8">
        {embed ? (
          <EmbedOriginsForm initial={embed.origins} />
        ) : (
          <EmbedOriginsLoadError />
        )}
      </div>
    </div>
  );
}

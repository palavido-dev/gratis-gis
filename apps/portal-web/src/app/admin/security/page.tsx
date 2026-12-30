// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';

import type { PortalInfo } from '@gratis-gis/shared-types';

import { apiFetch, publicApiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { OldAddressLinks } from './old-address-links';
import { signInAddressOf } from './sign-in-address';
import { SecurityForm, type SecurityState } from './security-form';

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
  // When it cannot be read, the page says so and shows no redirect address. The failure is logged.
  let issuer = '';
  try {
    issuer = signInAddressOf(await publicApiFetch<Pick<PortalInfo, 'auth'>>('/api/portal-info'));
  } catch (err) {
    console.error('Admin > Sign-in could not read the sign-in address from portal-info:', err instanceof Error ? err.message : err);
  }
  let state = EMPTY;
  let error: string | null = null;
  // The sign-in settings are for the operator organization. Any other
  // admin is sent to the Addresses page, which every admin has.
  try {
    state = await apiFetch<SecurityState>('/api/admin/security');
  } catch (err) {
    if ((err as { status?: number }).status === 403) {
      redirect('/admin/addresses');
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
      <OldAddressLinks />
      {error ? (
        <p className="rounded-md border border-border bg-surface-1 px-4 py-3 text-sm text-ink-0">
          {error}
        </p>
      ) : (
        <SecurityForm initial={state} issuer={issuer} />
      )}
    </div>
  );
}

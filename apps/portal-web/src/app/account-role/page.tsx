// SPDX-License-Identifier: AGPL-3.0-or-later
import { headers } from 'next/headers';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { MismatchSignOut } from '../org-mismatch/sign-out';

export const dynamic = 'force-dynamic';

/**
 * Shown when someone signs in with an account whose role the portal does
 * not know (for example a typo in the sign-in provider). It grants nothing
 * and loads nothing of the organization; it says what to ask for.
 */
export default async function AccountRolePage() {
  const locale = await getServerLocale();
  await headers();
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="w-full max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">{t('orgAddress.roleTitle', undefined, locale)}</h1>
        <p className="mt-2 text-sm text-ink-1">{t('orgAddress.roleBody', undefined, locale)}</p>
        <div className="mt-4 text-sm">
          <MismatchSignOut label={t('orgAddress.mismatchSignOut', undefined, locale)} />
        </div>
      </div>
    </div>
  );
}

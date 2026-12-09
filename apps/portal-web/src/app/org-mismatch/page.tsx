// SPDX-License-Identifier: AGPL-3.0-or-later
import { headers } from 'next/headers';
import { MyOrganizationsList } from '@/components/my-organizations-list';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { fetchMyOrganizations } from '@/lib/my-organizations';
import { MismatchSignOut } from './sign-out';
import { ViewAsVisitor } from './view-as-visitor';

export const dynamic = 'force-dynamic';

/**
 * Shown when someone is signed in but is not a member of the
 * organization at this address. Nothing of the organization is
 * loaded here. It lists the organizations the person does belong to,
 * each as a link to its own address.
 */
export default async function OrgMismatchPage() {
  const locale = await getServerLocale();
  await headers();
  const orgs = await fetchMyOrganizations();
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="w-full max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">
          {t('orgAddress.mismatchTitle', undefined, locale)}
        </h1>
        <p className="mt-2 text-sm text-ink-1">
          {orgs.length > 0
            ? t('orgAddress.mismatchPick', undefined, locale)
            : t('orgAddress.mismatchNone', undefined, locale)}
        </p>
        {orgs.length > 0 ? <MyOrganizationsList orgs={orgs} /> : null}
        <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <ViewAsVisitor label={t('orgAddress.mismatchVisitor', undefined, locale)} />
          <MismatchSignOut label={t('orgAddress.mismatchSignOut', undefined, locale)} />
        </div>
      </div>
    </div>
  );
}

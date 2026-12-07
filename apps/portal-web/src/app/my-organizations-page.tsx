// SPDX-License-Identifier: AGPL-3.0-or-later
import { MyOrganizationsList } from '@/components/my-organizations-list';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import type { MyOrganization } from '@/lib/my-organizations';
import { MismatchSignOut } from './org-mismatch/sign-out';

/** The shared address, for a signed-in person: where to go. */
export async function MyOrganizationsPage({ orgs }: { orgs: MyOrganization[] }) {
  const locale = await getServerLocale();
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="w-full max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">
          {t('orgAddress.switchTitle', undefined, locale)}
        </h1>
        <MyOrganizationsList orgs={orgs} />
        <div className="mt-4 text-sm">
          <MismatchSignOut label={t('orgAddress.mismatchSignOut', undefined, locale)} />
        </div>
      </div>
    </div>
  );
}

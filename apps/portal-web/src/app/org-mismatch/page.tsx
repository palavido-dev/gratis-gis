// SPDX-License-Identifier: AGPL-3.0-or-later
import { headers } from 'next/headers';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { isSlugShape, tenantOrigin } from '@/lib/tenant-host';
import { MismatchSignOut } from './sign-out';

export const dynamic = 'force-dynamic';

/**
 * Shown when someone is signed in to one organization and opens the
 * address of another. Nothing of either organization is loaded here.
 * It links to the person's own address when the sign-in names one.
 */
export default async function OrgMismatchPage(props: {
  searchParams?: Promise<{ org?: string | string[] }>;
}) {
  const locale = await getServerLocale();
  await headers();
  const raw = (await props.searchParams)?.org;
  const org = typeof raw === 'string' && isSlugShape(raw) ? raw : undefined;
  const target = org ? tenantOrigin(org) : null;
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">
          {t('orgAddress.mismatchTitle', undefined, locale)}
        </h1>
        <p className="mt-2 text-sm text-ink-1">
          {org
            ? t('orgAddress.mismatchBody', { org }, locale)
            : t('orgAddress.mismatchBodyGeneric', undefined, locale)}
        </p>
        <div className="mt-4 flex items-center gap-4 text-sm">
          {target ? (
            <a href={target} className="font-medium underline hover:text-ink-0">
              {t('orgAddress.mismatchGo', undefined, locale)}
            </a>
          ) : null}
          <MismatchSignOut label={t('orgAddress.mismatchSignOut', undefined, locale)} />
        </div>
      </div>
    </div>
  );
}

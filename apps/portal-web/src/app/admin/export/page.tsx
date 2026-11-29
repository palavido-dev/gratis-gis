// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';
import { Download } from 'lucide-react';

import { apiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { ExportView } from './export-view';

export async function generateMetadata() {
  const locale = await getServerLocale();
  return { title: t('orgExport.adminTitle', undefined, locale) };
}

/**
 * Admin page for exporting the whole organization (#869, #900).
 * It works while the organization is read-only or suspended: the
 * export routes allow both, and the portal's suspended notice links
 * here. The API is the real guard; the redirect only spares a
 * non-admin a raw refusal.
 */
export default async function AdminExportPage() {
  let me: { orgRole: string };
  try {
    me = await apiFetch<{ orgRole: string }>('/api/users/me');
  } catch {
    redirect('/items');
  }
  if (me.orgRole !== 'admin') redirect('/items');
  const locale = await getServerLocale();

  return (
    <div className="w-full max-w-4xl pb-10 pt-4">
      <header className="mb-6 flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-md bg-accent/10 text-accent">
          <Download className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t('orgExport.adminTitle', undefined, locale)}
          </h1>
          <p className="mt-0.5 text-sm text-muted">{t('orgExport.adminIntro', undefined, locale)}</p>
        </div>
      </header>
      <ExportView scope="org" />
    </div>
  );
}

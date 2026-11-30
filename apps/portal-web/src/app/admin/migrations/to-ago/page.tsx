// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ArrowLeft, CloudUpload } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { ToAgoView } from './to-ago-view';

/**
 * Admin-only "Send to ArcGIS" page (#870). Agree, sign in, dry run,
 * send. The ArcGIS token never reaches this page: the server keeps it.
 */
export default async function AdminMigrateToAgoPage() {
  let me: { orgRole: string };
  try {
    me = await apiFetch<{ orgRole: string }>('/api/users/me');
  } catch {
    redirect('/items');
  }
  if (me.orgRole !== 'admin') redirect('/items');
  const locale = await getServerLocale();

  return (
    <div className="w-full max-w-5xl pb-10 pt-4">
      <Link
        href="/admin/migrations"
        className="mb-3 inline-flex items-center gap-1 text-xs text-muted hover:text-ink-0"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        {t('adminExportAgo.back', undefined, locale)}
      </Link>
      <header className="mb-6 flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-md bg-accent/10 text-accent">
          <CloudUpload className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t('adminExportAgo.title', undefined, locale)}
          </h1>
          <p className="mt-0.5 text-sm text-muted">
            {t('adminExportAgo.intro', undefined, locale)}
          </p>
        </div>
      </header>
      <ToAgoView />
    </div>
  );
}

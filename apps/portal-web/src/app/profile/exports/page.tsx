// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { Download } from 'lucide-react';

import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { ExportView } from '@/app/admin/export/export-view';

export async function generateMetadata() {
  const locale = await getServerLocale();
  return { title: t('orgExport.myTitle', undefined, locale) };
}

/**
 * "Download my items": the signed-in person exports the items they
 * own. Open to every member; the API limits it to their own items.
 */
export default async function MyExportsPage() {
  const locale = await getServerLocale();
  return (
    <div className="mx-auto w-full max-w-4xl px-6 pb-10 pt-6">
      <Link href="/profile" className="text-xs text-muted hover:text-ink-0 hover:underline">
        {t('nav.profile', undefined, locale)}
      </Link>
      <header className="mb-6 mt-3 flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-md bg-accent/10 text-accent">
          <Download className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t('orgExport.myTitle', undefined, locale)}
          </h1>
          <p className="mt-0.5 text-sm text-muted">{t('orgExport.myIntro', undefined, locale)}</p>
        </div>
      </header>
      <ExportView scope="user" />
    </div>
  );
}

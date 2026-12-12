// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';
import { FolderInput } from 'lucide-react';

import { apiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import type { TileDownloadOverview } from './tile-download-panel';
import { TileImportView, type TileImportOverview } from './tile-import-view';

/**
 * Admin -> Import a big tile file: pick a file from the one folder
 * the operator set aside on the server and turn it into a tile layer.
 */
export default async function AdminTileImportPage() {
  let me: { orgRole: string };
  try {
    me = await apiFetch<{ orgRole: string }>('/api/users/me');
  } catch {
    redirect('/items');
  }
  if (me.orgRole !== 'admin') redirect('/items');
  const locale = await getServerLocale();

  let view: TileImportOverview | null = null;
  let download: TileDownloadOverview | null = null;
  let error: string | null = null;
  try {
    view = await apiFetch<TileImportOverview>('/api/admin/tile-import');
    // The area download is a bonus on this page: without it the import still works.
    download = await apiFetch<TileDownloadOverview>('/api/admin/tile-download').catch(() => null);
  } catch (err) {
    error = err instanceof Error ? err.message : t('adminTileImport.loadError', undefined, locale);
  }

  return (
    <div className="w-full max-w-4xl pb-10 pt-4">
      <header className="mb-6 flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-md bg-accent/10 text-accent">
          <FolderInput className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t('adminHome.cards.tileImport.title', undefined, locale)}
          </h1>
          <p className="mt-0.5 text-sm text-muted">{t('adminTileImport.pageIntro', undefined, locale)}</p>
        </div>
      </header>
      {error ? (
        <div className="mb-6 rounded-lg border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger">
          <p className="font-medium">{t('adminTileImport.loadError', undefined, locale)}</p>
          <p className="mt-1 text-danger/90">{error}</p>
        </div>
      ) : view ? (
        <TileImportView initial={view} download={download} />
      ) : null}
    </div>
  );
}

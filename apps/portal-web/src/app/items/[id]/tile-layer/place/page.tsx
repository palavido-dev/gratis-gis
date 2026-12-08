// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import type { Item, TileLayerGeoref } from '@gratis-gis/shared-types';
import { apiFetch } from '@/lib/api';
import { getServerLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { PlaceImageTool } from '../../../new/place-image/place-image-tool';

export const metadata = { title: 'Adjust placement' };

export default async function AdjustPlacementPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const locale = await getServerLocale();
  const item = await apiFetch<Item>(`/api/items/${id}`).catch(() => null);
  const me = await apiFetch<{ id: string; orgId?: string; orgRole?: string }>('/api/users/me');
  // Owner, or an admin of the item's own org: the same rule the item page
  // uses for its management buttons. The server enforces it too.
  const canManage =
    item !== null &&
    (me.id === item.ownerId || (me.orgRole === 'admin' && me.orgId === item.orgId));
  if (!canManage) notFound();
  const georef = (item?.data as { georef?: TileLayerGeoref } | undefined)?.georef;
  if (!item || item.type !== 'tile_layer' || !georef) notFound();
  return (
    <div className="mx-auto w-full max-w-6xl px-6 py-8">
      <Link
        href={`/items/${id}`}
        className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-ink-0"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('placeImage.backToItem', undefined, locale)}
      </Link>
      <h1 className="text-3xl font-semibold tracking-tight">
        {t('placeImage.adjustTitle', undefined, locale)}
      </h1>
      <p className="mt-2 mb-6 max-w-2xl text-sm text-muted">
        {t('placeImage.adjustIntro', undefined, locale)}
      </p>
      <PlaceImageTool
        existing={{
          itemId: id,
          title: item.title,
          sourceKey: georef.sourceKey,
          sourceFileName: georef.sourceFileName,
          points: georef.points,
        }}
      />
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import type { CapabilityKey } from '@gratis-gis/shared-types';
import { apiFetch } from '@/lib/api';
import { hasCapability } from '@/lib/capabilities';
import { getServerLocale } from '@/lib/i18n/server';
import { t } from '@/lib/i18n';
import { PlaceImageTool } from './place-image-tool';

export const metadata = { title: 'Place an image on the map' };

export default async function PlaceImagePage() {
  const locale = await getServerLocale();
  const me = await apiFetch<{ capabilities: CapabilityKey[] }>('/api/users/me');
  const allowed = hasCapability(me, 'can_publish_items');
  return (
    <div className="mx-auto w-full max-w-6xl px-6 py-8">
      <Link
        href="/items/new"
        className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-ink-0"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('placeImage.back', undefined, locale)}
      </Link>
      <h1 className="text-3xl font-semibold tracking-tight">
        {t('placeImage.title', undefined, locale)}
      </h1>
      <p className="mt-2 mb-6 max-w-2xl text-sm text-muted">
        {t('placeImage.intro', undefined, locale)}
      </p>
      {allowed ? (
        <PlaceImageTool />
      ) : (
        <section className="rounded-lg border border-border bg-surface-1 p-4 text-sm text-muted shadow-card">
          {t('newItem.viewerBlocked', undefined, locale)}
        </section>
      )}
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import type { CapabilityKey } from '@gratis-gis/shared-types';
import { apiFetch } from '@/lib/api';
import { hasCapability } from '@/lib/capabilities';
import {
  NewItemWizard,
  type AppTemplateSummary,
} from './wizard';
import { getServerLocale } from '@/lib/i18n/server';
import { getPortalFeatures } from '@/lib/portal-features';
import { t } from '@/lib/i18n';

export const metadata = { title: 'New item' };

export default async function NewItemPage() {
  const locale = await getServerLocale();

  // The API refuses creation without `can_publish_items`, so a viewer
  // who reaches this URL directly (bookmark, shared link, or the
  // header link before it was gated) would otherwise pick a type,
  // fill in a whole form, and collect a 403 on the last click. Say so
  // on arrival instead. This is a courtesy, not the enforcement: the
  // gate that matters is in ItemsService.create, and this reads the
  // same capability it does so an admin-granted override agrees.
  const me = await apiFetch<{ capabilities: CapabilityKey[]; orgRole?: string }>(
    '/api/users/me',
  );
  if (!hasCapability(me, 'can_publish_items')) {
    return (
      <div className="mx-auto w-full max-w-4xl px-6 py-10">
        <Link
          href="/items"
          className="mb-6 inline-flex items-center gap-1 text-sm text-muted hover:text-ink-0"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('common.backToItems', undefined, locale)}
        </Link>
        <header className="mb-4">
          <p className="text-sm text-muted">
            {t('itemsPage.eyebrow', undefined, locale)}
          </p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight">
            {t('newItem.pageTitle', undefined, locale)}
          </h1>
        </header>
        <section className="rounded-lg border border-border bg-surface-1 p-4 text-sm text-muted shadow-card">
          {t('newItem.viewerBlocked', undefined, locale)}
        </section>
      </div>
    );
  }

  // #221: the picker only offers Script when the portal can run one.
  const features = await getPortalFeatures();
  // #22: load all app_template items the user can read so the
  // Custom Web App gallery can show built-in starters AND any
  // user-saved templates side-by-side.  Failure here drops to an
  // empty list, which the wizard handles with a friendly empty
  // state; create still works (the user can save a blank app and
  // edit from there).
  let appTemplates: AppTemplateSummary[] = [];
  try {
    type ItemListResponse = {
      id: string;
      title: string;
      description: string;
      tags: string[];
      ownerId: string;
      data?: unknown;
    }[];
    const rows = await apiFetch<ItemListResponse>(
      '/api/items?type=app_template&lite=1',
    );
    appTemplates = rows.map((r) => ({
      itemId: r.id,
      title: r.title,
      description: r.description,
      tags: r.tags,
    }));
  } catch {
    // Empty list is the right fallback; the wizard handles it.
  }

  return (
    <div className="mx-auto w-full max-w-4xl px-6 py-10">
      <Link
        href="/items"
        className="mb-6 inline-flex items-center gap-1 text-sm text-muted hover:text-ink-0"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('common.backToItems', undefined, locale)}
      </Link>

      <header className="mb-8">
        <p className="text-sm text-muted">{t('itemsPage.eyebrow', undefined, locale)}</p>
        <h1 className="mt-1 text-3xl font-semibold tracking-tight">
          {t('newItem.pageTitle', undefined, locale)}
        </h1>
        <p className="mt-2 max-w-2xl text-sm text-muted">
          {t('newItem.pageIntro', undefined, locale)}
        </p>
      </header>

      <Link
        href="/items/new/place-image"
        className="mb-6 flex items-center justify-between gap-4 rounded-lg border border-border bg-surface-1 p-4 shadow-card hover:border-accent"
      >
        <span>
          <span className="block text-sm font-semibold">
            {t('placeImage.entryTitle', undefined, locale)}
          </span>
          <span className="block text-sm text-muted">
            {t('placeImage.entryBody', undefined, locale)}
          </span>
        </span>
        <ArrowRight className="h-4 w-4 text-muted" aria-hidden />
      </Link>

      <NewItemWizard
        appTemplates={appTemplates}
        scriptsEnabled={features.scripts}
        canProbeBasemaps={me.orgRole === 'admin'}
      />
    </div>
  );
}

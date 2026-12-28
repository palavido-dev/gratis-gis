// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';
import { Building2 } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import type { BrandingConfig } from '../branding/page';
import { OrganizationForm } from './organization-form';

export default async function AdminOrganizationPage() {
  // Same guard as the landing page: the API enforces AdminGuard, this
  // only avoids landing a non-admin on a 403.
  let me: { orgRole: string; orgId?: string };
  try {
    me = await apiFetch<{ orgRole: string; orgId?: string }>('/api/users/me');
  } catch {
    redirect('/items');
  }
  if (me.orgRole !== 'admin') redirect('/items');

  const locale = await getServerLocale();

  let config: BrandingConfig;
  try {
    config = await apiFetch<BrandingConfig>('/api/admin/branding');
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : t('adminBranding.errLoad', undefined, locale);
    return (
      <div className="w-full max-w-4xl pb-10 pt-4">
        <div className="rounded-lg border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger">
          <p className="font-medium">
            {t('adminBranding.errLoadTitle', undefined, locale)}
          </p>
          <p className="mt-1 text-danger/90">{msg}</p>
        </div>
      </div>
    );
  }

  const basemaps = await apiFetch<
    Array<{ id: string; title: string; access?: string; orgId?: string }>
  >('/api/items?type=basemap').catch(() => []);

  return (
    <div className="w-full max-w-4xl pb-10 pt-4">
      <header className="mb-6 flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-md bg-accent/10 text-accent">
          <Building2 className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t('adminOrganization.title', undefined, locale)}
          </h1>
          <p className="mt-0.5 text-sm text-muted">
            {t('adminOrganization.pageIntro', undefined, locale)}
          </p>
        </div>
      </header>

      <OrganizationForm
        initial={config}
        basemaps={basemaps
          .filter((b) => b.access === 'org' || b.access === 'public')
          .filter((b) => !b.orgId || !me.orgId || b.orgId === me.orgId)
          .map((b) => ({ id: b.id, title: b.title }))}
      />
    </div>
  );
}

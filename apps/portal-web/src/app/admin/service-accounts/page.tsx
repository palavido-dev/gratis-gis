// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';
import { Bot } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { ServiceAccountsView } from './service-accounts-view';

export default async function ServiceAccountsPage() {
  let me: { id: string; orgRole: string };
  try {
    me = await apiFetch<{ id: string; orgRole: string }>('/api/users/me');
  } catch {
    redirect('/items');
  }
  if (me.orgRole !== 'admin') redirect('/items');
  const locale = await getServerLocale();
  return (
    <div className="w-full max-w-5xl pb-10 pt-4">
      <header className="mb-6 flex items-center gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-md bg-accent/10 text-accent">
          <Bot className="h-5 w-5" />
        </span>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t('adminService.title', undefined, locale)}</h1>
          <p className="mt-0.5 text-sm text-muted">{t('adminService.intro', undefined, locale)}</p>
        </div>
      </header>
      <ServiceAccountsView />
    </div>
  );
}

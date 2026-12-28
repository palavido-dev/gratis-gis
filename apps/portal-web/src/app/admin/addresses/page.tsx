// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';

import { apiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { CustomDomainsForm, type CustomDomain } from './custom-domains-form';
import { EmbedOriginsForm } from './embed-origins-form';

/**
 * Where the organization is reached: its own web address and the sites
 * that may show its apps inside their pages. Admins only, like the other
 * admin pages.
 */
export default async function AdminAddressesPage() {
  let me: { orgRole: string };
  try {
    me = await apiFetch<{ orgRole: string }>('/api/users/me');
  } catch {
    redirect('/items');
  }
  if (me.orgRole !== 'admin') redirect('/items');
  const locale = await getServerLocale();

  // Each part loads on its own, so one that fails does not hide the other.
  const embed = await apiFetch<{ origins: string[] }>('/api/admin/security/embed-origins').catch(() => null);
  // Answers only on a hosted install that gives orgs their own addresses.
  const domains = await apiFetch<{ domains: CustomDomain[] }>('/api/admin/custom-domains').catch(() => null);

  return (
    <div className="w-full max-w-3xl pb-10 pt-4">
      <h1 className="text-xl font-semibold text-ink-0">{t('nav.addresses', undefined, locale)}</h1>
      <p className="mt-2 mb-6 text-sm text-ink-1">{t('adminAddresses.pageIntro', undefined, locale)}</p>
      {domains ? <CustomDomainsForm initial={domains.domains} /> : null}
      {embed ? (
        <div className={domains ? 'mt-8' : undefined}>
          <EmbedOriginsForm initial={embed.origins} />
        </div>
      ) : null}
      {!domains && !embed ? (
        <p className="rounded-md border border-border bg-surface-1 px-4 py-3 text-sm text-ink-0">
          {t('adminAddresses.errLoad', undefined, locale)}
        </p>
      ) : null}
    </div>
  );
}

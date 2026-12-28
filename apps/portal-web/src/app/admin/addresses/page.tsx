// SPDX-License-Identifier: AGPL-3.0-or-later
import { redirect } from 'next/navigation';

import { apiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { CustomDomainsForm, CustomDomainsLoadError, type CustomDomain } from './custom-domains-form';
import { EmbedOriginsForm, EmbedOriginsLoadError } from './embed-origins-form';

/**
 * Where the organization is reached: its own web address, and the sites
 * its apps may show inside them (the Embed widget; this does not let other
 * sites frame the portal). Admins only, like the other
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
  // A 403 means this admin is not offered the part (not an error); anything else shows the error line.
  let embed: { origins: string[] } | null = null;
  let embedOffered = true;
  try {
    embed = await apiFetch<{ origins: string[] }>('/api/admin/security/embed-origins');
  } catch (err) {
    if ((err as { status?: number }).status === 403) embedOffered = false;
  }
  // The web address part answers only on an install that gives organizations their own
  // addresses; there the server says "not found" and the part is simply not offered.
  // Any other failure shows the error line, so it never just disappears.
  let domains: { domains: CustomDomain[] } | null = null;
  let domainsFailed = false;
  try {
    domains = await apiFetch<{ domains: CustomDomain[] }>('/api/admin/custom-domains');
  } catch (err) {
    domainsFailed = (err as { status?: number }).status !== 404;
  }

  return (
    <div className="w-full max-w-3xl pb-10 pt-4">
      <h1 className="text-xl font-semibold text-ink-0">{t('nav.addresses', undefined, locale)}</h1>
      <p className="mt-2 mb-6 text-sm text-ink-1">{t(domains || domainsFailed ? 'adminAddresses.pageIntro' : embedOffered ? 'adminAddresses.pageIntroSitesOnly' : 'adminAddresses.pageIntroNone', undefined, locale)}</p>
      {domains ? <CustomDomainsForm initial={domains.domains} /> : domainsFailed ? <CustomDomainsLoadError /> : null}
      {!domains && !domainsFailed && !embedOffered ? (
        <p className="rounded-md border border-border bg-surface-1 px-4 py-3 text-sm text-ink-0">
          {t('adminAddresses.nothing', undefined, locale)}
        </p>
      ) : null}
      {embedOffered ? (
        <div className={domains || domainsFailed ? 'mt-8' : undefined}>
          {embed ? <EmbedOriginsForm initial={embed.origins} /> : <EmbedOriginsLoadError />}
        </div>
      ) : null}
    </div>
  );
}

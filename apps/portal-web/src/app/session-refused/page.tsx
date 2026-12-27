// SPDX-License-Identifier: AGPL-3.0-or-later
import { headers } from 'next/headers';
import type { PortalInfo } from '@gratis-gis/shared-types';
import { publicApiFetch } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { REFUSAL_CODES, type RefusalCode } from '@/lib/session-refusal';
import { RefusedActions } from './refused-actions';

export const dynamic = 'force-dynamic';

/**
 * Shown when the server turns away a whole session: the organization now
 * requires its identity provider, the account was turned off or deleted, or
 * the organization is not available. It loads nothing of the organization
 * and says in plain words what happened and what to do. The look comes from
 * the shared sign-in layout; this keeps the markup simple.
 */
export default async function SessionRefusedPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string; provider?: string }>;
}) {
  const locale = await getServerLocale();
  await headers();
  const q = await searchParams;
  const code: RefusalCode = (REFUSAL_CODES as readonly string[]).includes(q.code ?? '')
    ? (q.code as RefusalCode)
    : 'not_attached';
  const provider = /^[a-z][a-z0-9_-]{0,39}$/.test(q.provider ?? '') ? (q.provider as string) : null;
  const key = {
    provider_required: 'Provider',
    emergency_address: 'Emergency',
    account_disabled: 'Disabled',
    account_deleted: 'Deleted',
    org_unavailable: 'Unavailable',
    not_attached: 'NotAttached',
  }[code];
  const name = (provider ? await providerName(provider) : null) ?? provider ?? t('orgAddress.refusedProviderFallback', undefined, locale);
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="w-full max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">
          {t(`orgAddress.refused${key}Title`, { provider: name }, locale)}
        </h1>
        <p className="mt-2 text-sm text-ink-1">{t(`orgAddress.refused${key}Body`, { provider: name }, locale)}</p>
        <RefusedActions
          goesToProvider={code === 'provider_required'}
          signOutLabel={t('orgAddress.mismatchSignOut', undefined, locale)}
          providerLabel={t('orgAddress.refusedProviderGo', { provider: name }, locale)}
        />
      </div>
    </div>
  );
}

/** The name people know the provider by, from the public portal info; null when unknown. */
async function providerName(alias: string): Promise<string | null> {
  try {
    const info = await publicApiFetch<PortalInfo>('/api/portal-info');
    const name = info.auth.providerOnly === alias ? info.auth.providerOnlyName : null;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

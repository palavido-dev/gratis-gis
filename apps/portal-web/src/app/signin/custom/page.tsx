// SPDX-License-Identifier: AGPL-3.0-or-later
import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';

import { apiFetch } from '@/lib/api';
import { authOptions } from '@/lib/auth';
import { isCustomHostRequest } from '@/lib/custom-host';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { cookies, headers } from 'next/headers';
import { notFound } from 'next/navigation';

import { ConsentForm } from './consent-form';

export const dynamic = 'force-dynamic';

const STATE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * The consent step of signing in on an org's own address. The person
 * arrives from that address and sees exactly which address and which
 * account they are about to sign in with. Nothing is handed over until
 * they press Continue. The one exception is a person who was not signed
 * in and has just signed in for this very hand-off (see begin/route.ts):
 * they went to this address's sign-in on purpose. A person who was already
 * signed in always gets the question, because a silent hand-off would let
 * anyone who controls an address's DNS collect codes for them.
 *
 * Shown at the org's own `<slug>.<base>` address only.
 */
export default async function CustomSignInConsentPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  if (isCustomHostRequest(await headers())) notFound();
  const sp = await searchParams;
  const host = typeof sp.host === 'string' ? sp.host : '';
  const state = typeof sp.state === 'string' ? sp.state : '';
  const failed = sp.error === '1';
  const locale = await getServerLocale();
  if (!host || !STATE_SHAPE.test(state)) notFound();

  const session = await getServerSession(authOptions);
  if (!session) {
    // Via the route that notes this person is signing in for this
    // hand-off, so coming back needs no second Continue.
    redirect(
      `/signin/custom/begin?host=${encodeURIComponent(host)}&state=${encodeURIComponent(state)}`,
    );
  }
  // Only a person sent to sign in by this very hand-off skips Continue:
  // the cookie is set by this address alone, so a link that someone else
  // makes up cannot carry it.
  const auto = !failed && (await cookies()).get('gg_custom_fresh')?.value === state;

  let info: { host: string; email: string } | null = null;
  try {
    info = await apiFetch<{ host: string; email: string }>(
      `/api/custom-signin/consent-info?host=${encodeURIComponent(host)}`,
    );
  } catch {
    info = null;
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="w-full max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        {info ? (
          <>
            <h1 className="text-base font-semibold text-ink-0">
              {t('auth.customConsentTitle', { host: info.host }, locale)}
            </h1>
            <p className="mt-2 text-sm text-ink-1">
              {t('auth.customConsentBody', { host: info.host, email: info.email }, locale)}
            </p>
            <ConsentForm
              host={info.host}
              state={state}
              email={info.email}
              auto={auto}
              failed={failed}
            />
          </>
        ) : (
          <p className="text-sm text-ink-1">
            {t('auth.customConsentUnavailable', undefined, locale)}
          </p>
        )}
      </div>
    </div>
  );
}

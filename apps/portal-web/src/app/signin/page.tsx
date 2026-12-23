// SPDX-License-Identifier: AGPL-3.0-or-later
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { decideSignInOrigin } from '@/lib/auth-origin';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { redirect } from 'next/navigation';
import { classifyHost, hostRoutingOn, isCustomHostShape } from '@/lib/tenant-host';
import { returnPathFromCallback } from '@/lib/custom-host';
import { publicApiFetch } from '@/lib/api';
import type { PortalInfo } from '@gratis-gis/shared-types';
import { SignInClient } from './sign-in-client';

/**
 * Custom sign-in page wired to NextAuth via authOptions.pages.signIn.
 *
 * When this host is the configured public URL, the client immediately
 * redirects to Keycloak. When it is not (a Tailscale name while
 * sign-in is still pinned to the LAN address), do not start OAuth:
 * that redirect is what sends the browser to the LAN IP.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams?: Promise<{ callbackUrl?: string | string[]; local?: string | string[] }>;
}) {
  const locale = await getServerLocale();
  const headerList = await headers();
  // An org's own address (maps.example.org) does not run NextAuth. Its
  // sign-in is the hand-off: the API sends the person to the org's
  // `<slug>.<base>` address, where they agree to continue, and brings
  // them back with a one-time code (see custom-signin.controller.ts).
  if (hostRoutingOn()) {
    const kind = classifyHost(headerList.get('x-forwarded-host'));
    if (kind.kind === 'other' && isCustomHostShape(kind.host)) {
      const raw = (await searchParams)?.callbackUrl;
      const back = returnPathFromCallback(Array.isArray(raw) ? raw[0] : raw, kind.host);
      redirect(
        back === undefined
          ? '/api/custom-signin/start'
          : `/api/custom-signin/start?next=${encodeURIComponent(back)}`,
      );
    }
  }
  const decision = decideSignInOrigin(headerList.get('x-forwarded-host') ?? headerList.get('host'));
  if (!decision.allowed) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
        <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
          <h1 className="text-base font-semibold text-ink-0">
            {t('auth.wrongHostTitle', undefined, locale)}
          </h1>
          <p className="mt-2 text-sm text-ink-1">
            {t(
              'auth.wrongHostBody',
              { opened: decision.openedHost, canonical: decision.canonical },
              locale,
            )}
          </p>
          <pre className="mt-3 overflow-x-auto rounded bg-surface-0 p-3 text-xs text-ink-0">
            {`GRATIS_BASE_URL: ${decision.suggestedBaseUrl || decision.canonical}`}
          </pre>
          <p className="mt-3 text-xs text-muted">{t('auth.wrongHostRestart', undefined, locale)}</p>
        </div>
      </div>
    );
  }
  // The shared address has no workspace: signing in there lands on its
  // list of organizations, which is its home page.
  const sharedAddress =
    hostRoutingOn() &&
    classifyHost(headerList.get('x-forwarded-host') ?? headerList.get('host')).kind === 'reserved';
  // When the org requires its identity provider, go straight to it. The
  // emergency admin reaches the password form from /signin?local=1, which
  // sends no hint. Failing to read the setting never blocks sign-in.
  const local = (await searchParams)?.local;
  const wantsLocal = (Array.isArray(local) ? local[0] : local) === '1';
  const hint = wantsLocal || sharedAddress ? null : await providerHint();
  return (
    <Suspense
      fallback={
        <p className="p-6 text-sm text-muted">{t('auth.redirecting', undefined, locale)}</p>
      }
    >
      <SignInClient fallback={sharedAddress ? '/' : '/items'} providerHint={hint} />
    </Suspense>
  );
}

/** Alias of the one sign-in method the org requires, or null. */
async function providerHint(): Promise<string | null> {
  try {
    const info = await publicApiFetch<PortalInfo>('/api/portal-info');
    const alias = info.auth.providerOnly;
    return typeof alias === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(alias) ? alias : null;
  } catch {
    return null;
  }
}

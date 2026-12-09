// SPDX-License-Identifier: AGPL-3.0-or-later
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { decideSignInOrigin } from '@/lib/auth-origin';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';
import { notFound, redirect } from 'next/navigation';
import { classifyHost, hostRoutingOn, isCustomHostShape, tenantOrigin } from '@/lib/tenant-host';
import { forwardAddressHeaders } from '@/lib/tenant-host';
import { SignInClient } from './sign-in-client';

/**
 * Custom sign-in page wired to NextAuth via authOptions.pages.signIn.
 *
 * When this host is the configured public URL, the client immediately
 * redirects to Keycloak. When it is not (a Tailscale name while
 * sign-in is still pinned to the LAN address), do not start OAuth:
 * that redirect is what sends the browser to the LAN IP.
 */
export default async function SignInPage() {
  const locale = await getServerLocale();
  const headerList = await headers();
  // An org's own address (maps.example.org) never starts sign-in: people
  // sign in at the org's `<slug>.<base>` address, which this sends them to.
  if (hostRoutingOn()) {
    const kind = classifyHost(headerList.get('x-forwarded-host'));
    if (kind.kind === 'other' && isCustomHostShape(kind.host)) {
      const slug = await orgSlugAt(headerList);
      const target = slug ? tenantOrigin(slug) : null;
      if (target) redirect(`${target}/signin`);
      notFound();
    }
  }
  const decision = decideSignInOrigin(
    headerList.get('x-forwarded-host') ?? headerList.get('host'),
  );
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
          <p className="mt-3 text-xs text-muted">
            {t('auth.wrongHostRestart', undefined, locale)}
          </p>
        </div>
      </div>
    );
  }
  // The shared address has no workspace: signing in there lands on its
  // list of organizations, which is its home page.
  const sharedAddress =
    hostRoutingOn() &&
    classifyHost(headerList.get('x-forwarded-host') ?? headerList.get('host')).kind === 'reserved';
  return (
    <Suspense
      fallback={
        <p className="p-6 text-sm text-muted">{t('auth.redirecting', undefined, locale)}</p>
      }
    >
      <SignInClient fallback={sharedAddress ? '/' : '/items'} />
    </Suspense>
  );
}

/** The org a custom address belongs to, asked of the API (which 404s a name no org verified). */
async function orgSlugAt(headerList: Headers): Promise<string | null> {
  const base = (process.env.PORTAL_API_URL ?? process.env.NEXT_PUBLIC_PORTAL_API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
  try {
    const res = await fetch(`${base}/api/public/landing`, {
      cache: 'no-store',
      headers: forwardAddressHeaders(headerList),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { org?: { slug?: unknown } };
    return typeof body.org?.slug === 'string' ? body.org.slug : null;
  } catch {
    return null;
  }
}

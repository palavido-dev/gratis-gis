// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ReactNode } from 'react';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { apiFetch, hasSession } from '@/lib/api';
import { isCustomHostRequest } from '@/lib/custom-host';
import { headers as requestHeaders } from 'next/headers';
import { getPortalFeatures } from '@/lib/portal-features';
import { isSessionStale } from '@/lib/session-state';
import { AppShellChrome, type AppShellMe } from './app-shell-chrome';
import { OfflineIdentityGuard } from './offline-identity-guard';

/**
 * Server entry point for the global chrome. Fetches the session +
 * the current user's profile (server-only because it uses the
 * Keycloak access token), then hands everything to the client
 * AppShellChrome which decides how to render based on usePathname().
 *
 * The split exists because path-based chrome suppression has to be
 * client-side. We previously stamped x-gratis-pathname from
 * middleware and read it via headers() here, but that header
 * occasionally didn't propagate in prod -- the visible symptom was
 * the search-items top bar stacking on top of the field-runtime's
 * own header on iPhone, eating the vertical room the field
 * footer's "Add feature" button needed. usePathname() is always
 * accurate, so the suppression now lives on the client.
 */
export async function AppShell({ children }: { children: ReactNode }) {
  // An org's own address has no NextAuth session; the API's session is
  // the only one, and the API says who it is.
  const onCustomHost = isCustomHostRequest(await requestHeaders());
  const session = onCustomHost ? null : await getServerSession(authOptions);
  // #195 follow-up: a session whose Keycloak tokens are dead still
  // has a cookie and a name on it. The BFF already strips its access
  // token, so /api/users/me would 401; skip the round-trip and tell
  // the chrome to render the signed-out identity slot instead of
  // showing a profile the user no longer has.
  const stale = isSessionStale(session);

  let me: AppShellMe | null = null;
  if (onCustomHost) {
    if (await hasSession()) {
      try {
        me = await apiFetch<AppShellMe>('/api/users/me');
      } catch {
        me = null;
      }
    }
  } else if (session && !stale) {
    try {
      me = await apiFetch<AppShellMe>('/api/users/me');
    } catch {
      me = null;
    }
  }

  // Shared with the root layout via React cache, so the two callers
  // cost one round-trip per render rather than two.
  const features = await getPortalFeatures();

  return (
    <>
      {/* Outside the chrome on purpose: the field runtime renders
          without it, and that is the page where a device changing
          hands matters most. `me` is null for a stale session, which
          the guard reads as "no identity change", so session expiry
          alone never purges anything. */}
      <OfflineIdentityGuard userId={me?.id ?? null} />
      <AppShellChrome
        me={me}
        signedIn={onCustomHost ? me !== null : !!session}
        sessionStale={stale}
        fallbackName={onCustomHost ? (me?.fullName ?? null) : (session?.user?.name ?? null)}
        fallbackEmail={onCustomHost ? null : (session?.user?.email ?? null)}
        feedbackEnabled={features.feedback}
        appVersion={features.version}
      >
        {children}
      </AppShellChrome>
    </>
  );
}

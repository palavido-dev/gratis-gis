// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { signIn } from 'next-auth/react';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import { shouldRetryCallback } from '@/lib/signin-retry';

/**
 * Starts the Keycloak redirect. Mounted only after the server has
 * checked that this browser host is the configured sign-in address.
 */
export function SignInClient({
  fallback = '/items',
  providerHint = null,
}: {
  fallback?: string;
  /** Alias of the one sign-in method to go straight to, when the org requires it. */
  providerHint?: string | null;
}) {
  const t = useT();
  const locale = useLocale();
  const params = useSearchParams();
  const requested = params.get('callbackUrl');
  const callbackUrl =
    requested &&
    requested.startsWith('/') &&
    !requested.startsWith('//') &&
    requested !== '/'
      ? requested
      : fallback;

  // NextAuth sends a failed sign-in start back here with ?error=. Starting
  // it again from that page is what made an unreachable or misconfigured
  // identity provider loop forever on "Redirecting...", so the page says
  // what happened and leaves the next attempt to the person.
  const errorCode = params.get('error');
  // A callback that fails after the person has already signed in at the
  // provider (the sign-in cookie was gone, a second tab started over, the
  // page was open a long while) is cured by starting again: the provider
  // still has their session, so it completes without asking for anything.
  // Once per minute, so a cause that does not go away shows the message
  // instead of looping.
  const [callbackGaveUp, setCallbackGaveUp] = useState(false);
  const decided = useRef(false);
  const callbackFailure = errorCode === 'OAuthCallback';
  const failed = errorCode !== null && (errorCode !== 'OAuthCallback' || callbackGaveUp);

  useEffect(() => {
    // Decide once, even when React runs this effect twice in development.
    if (errorCode === 'OAuthCallback' && !decided.current) {
      decided.current = true;
      if (!shouldRetryCallback(safeSessionStorage())) {
        setCallbackGaveUp(true);
        return;
      }
    }
    if (failed) return;
    void signIn(
      'keycloak',
      { callbackUrl },
      // ui_locales makes Keycloak's own pages open in the person's language.
      providerHint === null ? { ui_locales: locale } : { ui_locales: locale, kc_idp_hint: providerHint },
    );
  }, [callbackUrl, errorCode, failed, providerHint, locale]);

  if (failed) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
        <div className="max-w-md rounded-md border border-border bg-surface-1 px-6 py-5 text-center shadow-card">
          <h1 className="text-base font-semibold text-ink-0">{t(callbackFailure ? 'auth.signInCallbackTitle' : 'auth.signInFailedTitle')}</h1>
          <p className="mt-2 text-sm text-ink-1">{t(callbackFailure ? 'auth.signInCallbackBody' : 'auth.signInFailedBody')}</p>
          <a
            href={`/signin?callbackUrl=${encodeURIComponent(callbackUrl)}`}
            className="mt-4 inline-block rounded-md bg-ink-0 px-4 py-2 text-sm text-surface-0"
          >
            {t('auth.signInTryAgain')}
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="rounded-md border border-border bg-surface-1 px-6 py-5 text-center shadow-card">
        <p className="text-sm text-ink-1">{t('auth.redirecting')}</p>
        <p className="mt-2 text-xs text-muted">
          {t('auth.redirectFallback')}{' '}
          <a
            href={`/api/auth/signin/keycloak?callbackUrl=${encodeURIComponent(
              callbackUrl,
            )}`}
            className="underline hover:text-ink-0"
          >
            {t('auth.continueToKeycloak')}
          </a>
          .
        </p>
      </div>
    </div>
  );
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

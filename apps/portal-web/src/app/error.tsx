// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect } from 'react';
import { AlertTriangle, RefreshCcw } from 'lucide-react';
import { SignOutButton } from '@/components/user-menu';
import { useT } from '@/lib/i18n/locale-context';

/**
 * Route-level error boundary. When a server component throws (most
 * often because portal-api is unreachable), we catch it here instead of
 * showing the raw dev-mode "Unhandled Runtime Error" overlay. In dev
 * the overlay still shows; this is what users see in production, and
 * also what appears if the overlay is dismissed.
 */
export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const t = useT();
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error('Route error:', error);
  }, [error]);

  const apiDown =
    error.message.includes('fetch failed') ||
    error.message.includes('ECONNREFUSED');
  // In production Next redacts a server component's message, so the
  // browser gets React's generic "Server Components render" text (or
  // "Minified React error #441") plus a digest that matches the
  // server log. Show a plain sentence instead, not that text.
  const redacted =
    !apiDown &&
    (error.message.includes('Server Components render') ||
      error.message.includes('Minified React error #441') ||
      (Boolean(error.digest) && error.message.length === 0));

  // Right after an update the server can still be starting, or the page
  // can be a stale copy from the old build. Reload once automatically;
  // the sessionStorage stamp stops a loop if the error is real.
  useEffect(() => {
    if (!redacted) return;
    try {
      const key = 'gg-route-error-reload';
      const last = Number(sessionStorage.getItem(key) ?? 0);
      if (Date.now() - last < 60_000) return;
      sessionStorage.setItem(key, String(Date.now()));
      const id = window.setTimeout(() => window.location.reload(), 1500);
      return () => window.clearTimeout(id);
    } catch {
      /* storage blocked: leave the manual button */
    }
  }, [redacted]);

  return (
    <div className="mx-auto w-full max-w-2xl px-6 py-16">
      <div className="rounded-lg border border-danger/30 bg-danger/5 p-6">
        <div className="flex items-center gap-2 text-danger">
          <AlertTriangle className="h-5 w-5" />
          <h1 className="text-lg font-semibold">{t('errors.generic')}</h1>
        </div>
        <p className="mt-3 text-sm text-ink-1">
          {apiDown
            ? t('errors.apiUnreachable')
            : redacted
              ? t('errors.serverRender')
              : error.message || t('errors.unexpected')}
        </p>
        <div className="mt-6 flex items-center gap-2">
          <button
            type="button"
            onClick={redacted ? () => window.location.reload() : reset}
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90"
          >
            <RefreshCcw className="h-4 w-4" />
            {redacted ? t('errors.reload') : t('errors.tryAgain')}
          </button>
          {/* Sign out must run the full client-side flow (NextAuth
              signOut() first, then the Keycloak end-session hop).
              A bare link to /api/auth/federated-logout leaves the
              NextAuth cookie alive, which for a dead session means
              the user lands right back on this error screen. */}
          <SignOutButton className="inline-flex h-9 items-center rounded-md border border-border bg-surface-1 px-3 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2">
            {t('nav.signOut')}
          </SignOutButton>
        </div>
        {error.digest ? (
          <p className="mt-4 text-xs text-muted">
            {t('errors.digest', { digest: error.digest })}
          </p>
        ) : null}
      </div>
    </div>
  );
}

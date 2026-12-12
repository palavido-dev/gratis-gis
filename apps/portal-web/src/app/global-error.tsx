// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect } from 'react';

/**
 * Last-resort boundary for an error while rendering the root layout,
 * where error.tsx cannot run. It replaces the whole document, so it
 * renders its own html and body, and it cannot use the locale context
 * or the app's styles. Reloads once in case the server was still
 * starting after an update.
 */
export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
}) {
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error('Global error:', error);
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
  }, [error]);

  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, padding: '4rem 1.5rem' }}>
        <div style={{ maxWidth: 640, margin: '0 auto' }}>
          <h1 style={{ fontSize: '1.125rem' }}>Something went wrong</h1>
          <p style={{ fontSize: '0.875rem' }}>
            This page could not be built on the server. If GratisGIS was just updated, give it a
            minute to finish starting, then reload. If it keeps happening, send the digest below to
            your administrator.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ padding: '0.5rem 0.75rem', fontSize: '0.875rem' }}
          >
            Reload page
          </button>
          {error.digest ? (
            <p style={{ fontSize: '0.75rem', color: '#666' }}>Digest: {error.digest}</p>
          ) : null}
        </div>
      </body>
    </html>
  );
}

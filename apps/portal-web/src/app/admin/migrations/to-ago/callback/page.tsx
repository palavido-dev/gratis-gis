// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import { apiErrorMessage } from '@/lib/api-error';
import { useT } from '@/lib/i18n/locale-context';

/**
 * Where ArcGIS sends the admin back to after the export sign-in. The
 * address holds a one-time code and the sealed state, both useless to
 * anyone but the server. This page only hands them to the server, which
 * trades the code for the token and keeps it. The token is never here.
 */
export default function ToAgoCallback() {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  const sent = useRef(false);

  useEffect(() => {
    // One try only: the code works once, and React may run effects twice.
    if (sent.current) return;
    sent.current = true;
    void (async () => {
      const q = new URLSearchParams(window.location.search);
      if (q.has('error')) {
        setError(`${q.get('error')}${q.get('error_description') ? `: ${q.get('error_description')}` : ''}`);
        return;
      }
      const code = q.get('code');
      const state = q.get('state');
      if (!code || !state) {
        setError(t('adminExportAgo.callbackMissing'));
        return;
      }
      try {
        const resp = await fetch('/api/portal/admin/export-ago/oauth/callback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, state }),
        });
        if (!resp.ok) throw new Error(await apiErrorMessage(resp));
        const job = (await resp.json()) as { id: string };
        window.location.replace(`/admin/migrations/to-ago?job=${encodeURIComponent(job.id)}`);
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, [t]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-6">
      <div className="w-full max-w-sm rounded-lg border border-border bg-surface-1 p-5 shadow-card">
        {error === null ? (
          <h1 className="text-base font-semibold">{t('adminExportAgo.callbackWorking')}</h1>
        ) : (
          <>
            <h1 className="text-base font-semibold text-danger">{t('adminExportAgo.callbackFailed')}</h1>
            <p className="mt-2 text-xs text-danger">{error}</p>
            <a
              href="/admin/migrations/to-ago"
              className="mt-3 inline-flex items-center rounded-md border border-border bg-surface-0 px-3 py-1.5 text-xs font-medium hover:bg-surface-2"
            >
              {t('adminExportAgo.startOver')}
            </a>
          </>
        )}
      </div>
    </div>
  );
}

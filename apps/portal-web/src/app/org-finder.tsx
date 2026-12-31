// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';

/**
 * "Find your organization", shown on the shared address. It holds no
 * organization data. It always shows the same reply, whatever the
 * email, so the page cannot be used to learn who has an account.
 */
export function OrgFinder() {
  const t = useT();
  const [email, setEmail] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    try {
      await fetch('/api/public/org-finder', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      });
    } catch {
      // The same reply on a failure too: nothing here may tell more.
    }
    setDone(true);
    setBusy(false);
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-0 p-4">
      <div className="w-full max-w-md rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">{t('orgAddress.findTitle')}</h1>
        <p className="mt-2 text-sm text-ink-1">{t('orgAddress.findBody')}</p>
        {done ? (
          <p role="status" className="mt-4 text-sm text-ink-0">
            {t('orgAddress.findDone')}
          </p>
        ) : (
          <form onSubmit={(e) => void submit(e)} className="mt-4 flex flex-col gap-3">
            <label className="text-sm text-ink-1" htmlFor="org-finder-email">
              {t('orgAddress.findEmail')}
            </label>
            <input
              id="org-finder-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="rounded border border-border bg-surface-0 px-3 py-2 text-sm"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded bg-accent px-3 py-2 text-sm font-medium text-accent-foreground disabled:opacity-60"
            >
              {t('orgAddress.findSend')}
            </button>
          </form>
        )}
        <p className="mt-4 text-sm text-ink-1">
          <a href="/signin" className="font-medium underline hover:text-ink-0">
            {t('orgAddress.findSignIn')}
          </a>
        </p>
      </div>
    </div>
  );
}

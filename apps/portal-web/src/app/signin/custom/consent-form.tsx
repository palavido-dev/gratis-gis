// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';

import { useT } from '@/lib/i18n/locale-context';

/**
 * The Continue button. It posts in the background and then moves the
 * browser to the address itself: a plain form post that redirects to
 * another site is stopped by the page policy (form-action 'self'), so
 * the button seemed to do nothing. Without script the form still posts
 * the old way. When `auto` is set the person has just signed in for
 * this hand-off, so it goes ahead on its own.
 */
export function ConsentForm({
  host,
  state,
  email,
  auto,
  failed,
}: {
  host: string;
  state: string;
  email: string;
  auto: boolean;
  failed: boolean;
}) {
  const t = useT();
  const [busy, setBusy] = useState(auto);
  const [error, setError] = useState(failed);
  const started = useRef(false);

  async function go() {
    setBusy(true);
    setError(false);
    try {
      const body = new FormData();
      body.set('host', host);
      body.set('state', state);
      const res = await fetch('/signin/custom/consent', {
        method: 'POST',
        body,
        headers: { accept: 'application/json' },
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => ({}))) as { redirect?: unknown; signin?: unknown };
      if (typeof data.signin === 'string') {
        window.location.assign(data.signin);
        return;
      }
      if (!res.ok || typeof data.redirect !== 'string') throw new Error('refused');
      window.location.assign(data.redirect);
    } catch {
      setBusy(false);
      setError(true);
    }
  }

  useEffect(() => {
    if (auto && !started.current) {
      started.current = true;
      void go();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      {busy ? <p className="mt-2 text-sm text-ink-1">{t('auth.customConsentSigningIn')}</p> : null}
      {error ? (
        <p className="mt-2 text-sm text-danger" role="alert">
          {t('auth.customConsentFailed')}
        </p>
      ) : null}
      <form
        method="post"
        action="/signin/custom/consent"
        className="mt-4 flex flex-wrap gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void go();
        }}
      >
        <input type="hidden" name="host" value={host} />
        <input type="hidden" name="state" value={state} />
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:opacity-90 disabled:opacity-60"
        >
          {t('auth.customConsentContinue', { email })}
        </button>
        <a href="/" className="rounded-md border border-border px-4 py-2 text-sm text-ink-0">
          {t('auth.customConsentCancel')}
        </a>
      </form>
    </>
  );
}

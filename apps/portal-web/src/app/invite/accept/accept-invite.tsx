// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useT } from '@/lib/i18n/locale-context';

type Phase = 'ready' | 'working' | 'done' | 'invalid' | 'error';

/**
 * One button. The code in the link is sent to the API, which checks it
 * against the signed-in e-mail and answers the same refusal for every
 * kind of failure, so this page does too.
 */
export function AcceptInvite() {
  const t = useT();
  const token = useSearchParams().get('token') ?? '';
  const [phase, setPhase] = useState<Phase>('ready');

  async function accept() {
    setPhase('working');
    try {
      const res = await fetch('/api/portal/org-invites/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (res.ok) {
        setPhase('done');
        window.location.assign('/items');
        return;
      }
      setPhase(res.status === 400 || res.status === 404 ? 'invalid' : 'error');
    } catch {
      setPhase('error');
    }
  }

  const message =
    token === ''
      ? t('orgInvites.acceptNoToken')
      : phase === 'done'
        ? t('orgInvites.acceptDone')
        : phase === 'invalid'
          ? t('orgInvites.acceptInvalid')
          : phase === 'error'
            ? t('orgInvites.acceptError')
            : null;

  return (
    <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
      <h1 className="text-base font-semibold text-ink-0">{t('orgInvites.acceptTitleGeneric')}</h1>
      <p className="mt-2 text-sm text-ink-1">{t('orgInvites.acceptBody')}</p>
      {message ? (
        <p role="status" className="mt-3 text-sm text-ink-1">
          {message}
        </p>
      ) : null}
      {token !== '' && phase !== 'done' && phase !== 'invalid' ? (
        <button
          type="button"
          disabled={phase === 'working'}
          onClick={() => void accept()}
          className="mt-4 inline-flex h-9 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-60"
        >
          {phase === 'working' ? t('orgInvites.acceptWorking') : t('orgInvites.acceptButton')}
        </button>
      ) : null}
    </div>
  );
}

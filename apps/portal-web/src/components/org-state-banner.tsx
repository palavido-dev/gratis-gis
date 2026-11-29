// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';

import { useT } from '@/lib/i18n/locale-context';

type OrgState = 'provisioning' | 'trial' | 'active' | 'read_only' | 'suspended' | 'deleting';

/**
 * Shows the org's lifecycle state (RB-12): a banner for a trial or a
 * read-only org, and a full-page notice for a suspended one (an admin
 * only gets this far; other members are refused at sign-in). Renders
 * nothing for an active org, and nothing on a self-hosted install,
 * where the API always answers `active`.
 */
export function OrgStateBanner({ children }: { children: React.ReactNode }) {
  const t = useT();
  const [state, setState] = useState<OrgState>('active');

  useEffect(() => {
    let cancel = false;
    fetch('/api/portal/org-state')
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { state?: OrgState } | null) => {
        if (!cancel && body?.state) setState(body.state);
      })
      .catch(() => {
        // Without an answer the org is treated as active; the API
        // still refuses what the state forbids.
      });
    return () => {
      cancel = true;
    };
  }, []);

  if (state === 'suspended') {
    return (
      <div className="mx-auto max-w-xl px-4 py-16 text-center" role="alert">
        <h1 className="text-xl font-semibold text-ink-0">{t('orgState.suspendedTitle')}</h1>
        <p className="mt-3 text-sm text-ink-1">{t('orgState.suspendedBody')}</p>
      </div>
    );
  }

  return (
    <>
      {state === 'read_only' && (
        <div className="border-b border-accent/40 bg-accent/10 px-4 py-2 text-sm text-ink-0" role="status">
          {t('orgState.readOnlyBanner')}
        </div>
      )}
      {state === 'trial' && (
        <div className="border-b border-accent/40 bg-accent/10 px-4 py-2 text-sm text-ink-0" role="status">
          {t('orgState.trialBanner')}
        </div>
      )}
      {children}
    </>
  );
}

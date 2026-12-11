// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';

import { useT } from '@/lib/i18n/locale-context';

type View = {
  clientName: string;
  verified: boolean;
  loopbackOnly: boolean;
  redirectHosts: string[];
  scopes: string[];
  /** The assistant asked to create content. */
  createRequested?: boolean;
  /** This organization allows assistants to create content. */
  createAvailable?: boolean;
  /** The assistant asked to plan edits of existing data. */
  editRequested?: boolean;
  /** This organization allows assistants to plan edits. */
  editAvailable?: boolean;
  email: string;
};

const ERROR_KEYS: Record<string, string> = {
  assistants_disabled: 'assistantConnect.errAssistantsDisabled',
  invalid_client: 'assistantConnect.errInvalidClient',
  invalid_redirect_uri: 'assistantConnect.errInvalidRedirect',
  expired: 'assistantConnect.errExpired',
};

/**
 * Asks the person to approve or refuse one assistant. The assistant's
 * name is shown with the address it will be sent back to, and a name the
 * portal cannot vouch for is marked as such.
 */
export function ConsentScreen() {
  const t = useT();
  const params = useSearchParams();
  const request = params.get('request') ?? '';
  const error = params.get('error');
  const [view, setView] = useState<View | null>(null);
  const [problem, setProblem] = useState<string | null>(
    error ? t(ERROR_KEYS[error] ?? ERROR_KEYS.expired!) : null,
  );
  const [busy, setBusy] = useState(false);
  // Never ticked for the person: creating is a separate yes.
  const [allowCreate, setAllowCreate] = useState(false);
  const [allowEdit, setAllowEdit] = useState(false);

  useEffect(() => {
    if (error || request === '') return;
    let live = true;
    void (async () => {
      try {
        const res = await fetch(`/api/portal/oauth/consent?request=${encodeURIComponent(request)}`);
        if (!live) return;
        if (res.ok) setView((await res.json()) as View);
        else if (res.status === 403) setProblem(t('assistantConnect.errForbidden'));
        else setProblem(t('assistantConnect.errExpired'));
      } catch {
        if (live) setProblem(t('assistantConnect.errNetwork'));
      }
    })();
    return () => {
      live = false;
    };
  }, [request, error]);

  async function answer(decision: 'approve' | 'deny') {
    setBusy(true);
    try {
      const res = await fetch('/api/portal/oauth/consent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ request, decision, ...(decision === 'approve' && allowCreate ? { allowCreate: true } : {}), ...(decision === 'approve' && allowEdit ? { allowEdit: true } : {}) }),
      });
      if (res.ok) {
        const out = (await res.json()) as { redirect: string };
        window.location.assign(out.redirect);
        return;
      }
      setProblem(t('assistantConnect.errExpired'));
    } catch {
      setProblem(t('assistantConnect.errNetwork'));
    }
    setBusy(false);
  }

  if (problem || (request === '' && !error)) {
    return (
      <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">{t('assistantConnect.consentTitle')}</h1>
        <p role="status" className="mt-2 text-sm text-ink-1">
          {problem ?? t('assistantConnect.errExpired')}
        </p>
      </div>
    );
  }
  if (view === null) {
    return (
      <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <p role="status" className="text-sm text-ink-1">
          {t('assistantConnect.loading')}
        </p>
      </div>
    );
  }
  return (
    <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
      <h1 className="text-base font-semibold text-ink-0">
        {t('assistantConnect.consentQuestion', { client: view.clientName })}
      </h1>
      <p className="mt-2 text-sm text-ink-1">
        {t('assistantConnect.consentIntro', { email: view.email, client: view.clientName })}
      </p>
      {view.createRequested && view.createAvailable ? (
        <label className="mt-3 flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-ink-1">
          <input
            type="checkbox"
            className="mt-1"
            checked={allowCreate}
            disabled={busy}
            onChange={(e) => setAllowCreate(e.target.checked)}
          />
          <span>{t('assistantConnect.allowCreate', { client: view.clientName })}</span>
        </label>
      ) : null}
      {view.editRequested && view.editAvailable ? (
        <label className="mt-3 flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-ink-1">
          <input
            type="checkbox"
            className="mt-1"
            checked={allowEdit}
            disabled={busy}
            onChange={(e) => setAllowEdit(e.target.checked)}
          />
          <span>{t('assistantConnect.allowEdit', { client: view.clientName })}</span>
        </label>
      ) : null}
      {view.editRequested && !view.editAvailable ? (
        <p className="mt-3 text-xs text-muted">
          {t('assistantConnect.editNotAllowed', { client: view.clientName })}
        </p>
      ) : null}
      {view.createRequested && !view.createAvailable ? (
        <p className="mt-3 text-xs text-muted">
          {t('assistantConnect.createNotAllowed', { client: view.clientName })}
        </p>
      ) : null}
      {!view.verified ? (
        <p className="mt-3 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-ink-1">
          {t('assistantConnect.unverified')}{' '}
          {view.loopbackOnly
            ? t('assistantConnect.unverifiedLoopback')
            : t('assistantConnect.unverifiedSentTo', { hosts: view.redirectHosts.join(', ') })}{' '}
          {t('assistantConnect.unverifiedWarning')}
        </p>
      ) : view.loopbackOnly || view.redirectHosts.length === 0 ? null : (
        <p className="mt-3 text-xs text-muted">
          {t('assistantConnect.returnsTo', { hosts: view.redirectHosts.join(', ') })}
        </p>
      )}
      <p className="mt-3 text-xs text-muted">{t('assistantConnect.disconnectAnytime')}</p>
      <div className="mt-4 flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void answer('approve')}
          className="inline-flex h-9 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-60"
        >
          {t('assistantConnect.approve')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void answer('deny')}
          className="inline-flex h-9 items-center rounded-md border border-border bg-surface-1 px-4 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2 disabled:opacity-60"
        >
          {t('assistantConnect.cancel')}
        </button>
      </div>
    </div>
  );
}

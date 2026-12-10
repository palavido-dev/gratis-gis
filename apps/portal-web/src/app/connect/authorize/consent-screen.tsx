// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';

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

const ERRORS: Record<string, string> = {
  assistants_disabled: 'This portal is not set up to connect AI assistants. Ask an administrator.',
  invalid_client: 'The assistant that sent you here is not recognized. Start the connection again from the assistant.',
  invalid_redirect_uri: 'The assistant sent an address this portal does not accept. Start the connection again from the assistant.',
  expired: 'This request has expired or was already answered. Start the connection again from the assistant.',
};

/**
 * Asks the person to approve or refuse one assistant. The assistant's
 * name is shown with the address it will be sent back to, and a name the
 * portal cannot vouch for is marked as such.
 */
export function ConsentScreen() {
  const params = useSearchParams();
  const request = params.get('request') ?? '';
  const error = params.get('error');
  const [view, setView] = useState<View | null>(null);
  const [problem, setProblem] = useState<string | null>(error ? (ERRORS[error] ?? ERRORS.expired!) : null);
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
        else if (res.status === 403) setProblem('Your account cannot connect an assistant. Guests and keys cannot.');
        else setProblem(ERRORS.expired!);
      } catch {
        if (live) setProblem('Could not reach the portal. Try again.');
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
      setProblem(ERRORS.expired!);
    } catch {
      setProblem('Could not reach the portal. Try again.');
    }
    setBusy(false);
  }

  if (problem || (request === '' && !error)) {
    return (
      <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <h1 className="text-base font-semibold text-ink-0">Connect an AI assistant</h1>
        <p role="status" className="mt-2 text-sm text-ink-1">
          {problem ?? ERRORS.expired}
        </p>
      </div>
    );
  }
  if (view === null) {
    return (
      <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
        <p role="status" className="text-sm text-ink-1">
          Loading
        </p>
      </div>
    );
  }
  return (
    <div className="max-w-lg rounded-md border border-border bg-surface-1 px-6 py-5 shadow-card">
      <h1 className="text-base font-semibold text-ink-0">Connect {view.clientName} to this portal?</h1>
      <p className="mt-2 text-sm text-ink-1">
        You are signed in as <strong>{view.email}</strong>. If you approve, {view.clientName} can read what you can
        read here. Unless you allow more below, it cannot change or delete anything.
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
          <span>
            Also let {view.clientName} create new content in your name: layers, maps, dashboards and apps. New items
            are private to you unless it shares them with a group you belong to, and they are marked as made by an
            assistant so you can find and remove them.
          </span>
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
          <span>
            Also let {view.clientName} plan changes to your existing data. It cannot change anything by itself: each plan
            waits in the portal until you open it, see exactly what would change and approve it. It works as you, on
            layers where you may edit every row, and an approved change can be undone.
          </span>
        </label>
      ) : null}
      {view.editRequested && !view.editAvailable ? (
        <p className="mt-3 text-xs text-muted">
          {view.clientName} asked to plan changes to existing data too. An administrator has not allowed that here, so it will not.
        </p>
      ) : null}
      {view.createRequested && !view.createAvailable ? (
        <p className="mt-3 text-xs text-muted">
          {view.clientName} asked to create content too. An administrator has not allowed that here, so it will only read.
        </p>
      ) : null}
      {!view.verified ? (
        <p className="mt-3 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-ink-1">
          This name was chosen by the assistant and the portal cannot confirm it.
          {view.loopbackOnly
            ? ' It runs on the same computer as your browser.'
            : ` It will be sent back to ${view.redirectHosts.join(', ')}.`}{' '}
          Only continue if you started this connection yourself.
        </p>
      ) : view.loopbackOnly || view.redirectHosts.length === 0 ? null : (
        <p className="mt-3 text-xs text-muted">It returns to {view.redirectHosts.join(', ')}.</p>
      )}
      <p className="mt-3 text-xs text-muted">You can disconnect it at any time under Settings, Connected apps.</p>
      <div className="mt-4 flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void answer('approve')}
          className="inline-flex h-9 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-60"
        >
          Approve
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void answer('deny')}
          className="inline-flex h-9 items-center rounded-md border border-border bg-surface-1 px-4 text-sm font-medium text-ink-1 shadow-card hover:bg-surface-2 disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

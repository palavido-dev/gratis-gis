// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, MailPlus } from 'lucide-react';
import { useLocale, useT } from '@/lib/i18n/locale-context';

interface PendingInvite {
  id: string;
  email: string;
  orgRole: string;
  expiresAt: string;
}

type Role = 'viewer' | 'contributor' | 'admin' | 'guest';

/**
 * Invite people to this organization by e-mail, and list the invitations
 * still waiting. The endpoints exist only where organizations have their
 * own addresses; anywhere else the list answers 404 and this renders
 * nothing.
 */
export function OrgInvitesPanel() {
  const t = useT();
  const locale = useLocale();
  const [available, setAvailable] = useState(false);
  const [pending, setPending] = useState<PendingInvite[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/portal/admin/org-invites');
      if (!res.ok) return;
      setPending((await res.json()) as PendingInvite[]);
      setAvailable(true);
    } catch {
      /* the panel stays hidden */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setNote(null);
    setError(null);
    try {
      const res = await fetch('/api/portal/admin/org-invites', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), orgRole: role }),
      });
      if (!res.ok) {
        // A guest the install does not allow, or one over the limit, has its own answer.
        if (role === 'guest' && res.status === 400) {
          setError(t('orgInvites.guestUnavailable'));
          return;
        }
        if (role === 'guest' && res.status === 409) {
          setError(t('orgInvites.guestLimit'));
          return;
        }
        throw new Error(String(res.status));
      }
      setNote(t('orgInvites.sent'));
      setEmail('');
      await load();
    } catch {
      setError(t('orgInvites.failed'));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setError(null);
    try {
      const res = await fetch(`/api/portal/admin/org-invites/${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(String(res.status));
      await load();
    } catch {
      setError(t('orgInvites.revokeFailed'));
    }
  }

  if (!available) return null;
  const date = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(iso));
  const roleLabel = (r: string) =>
    r === 'admin'
      ? t('orgInvites.roleAdmin')
      : r === 'contributor'
        ? t('orgInvites.roleContributor')
        : r === 'guest'
          ? t('orgInvites.roleGuest')
          : t('orgInvites.roleViewer');

  return (
    <div className="mb-3 rounded-md border border-border bg-surface-1 px-3 py-3 text-sm">
      <div className="font-medium text-ink-1">{t('orgInvites.title')}</div>
      <p className="mt-1 text-xs text-muted">{t('orgInvites.body')}</p>
      <form onSubmit={(e) => void send(e)} className="mt-2 flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-ink-2">
          {t('orgInvites.email')}
          <input
            type="email"
            required
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="h-8 w-64 rounded-md border border-border bg-surface-0 px-2 text-sm text-ink-0"
          />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-2">
          {t('orgInvites.role')}
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as Role)}
            className="h-8 rounded-md border border-border bg-surface-0 px-2 text-sm text-ink-0"
          >
            <option value="viewer">{t('orgInvites.roleViewer')}</option>
            <option value="contributor">{t('orgInvites.roleContributor')}</option>
            <option value="admin">{t('orgInvites.roleAdmin')}</option>
            <option value="guest">{t('orgInvites.roleGuest')}</option>
          </select>
        </label>
        <button
          type="submit"
          disabled={busy || email.trim() === ''}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-60"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MailPlus className="h-3.5 w-3.5" />}
          {busy ? t('orgInvites.sending') : t('orgInvites.send')}
        </button>
      </form>
      {note ? <p role="status" className="mt-2 text-xs text-ink-2">{note}</p> : null}
      {error ? (
        <p role="alert" className="mt-2 flex items-center gap-1 text-xs text-danger">
          <AlertTriangle className="h-3.5 w-3.5" />
          {error}
        </p>
      ) : null}
      {pending.length > 0 ? (
        <div className="mt-3">
          <div className="text-xs font-medium text-ink-1">{t('orgInvites.pendingTitle')}</div>
          <ul className="mt-1 divide-y divide-border">
            {pending.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 py-1.5 text-xs">
                <span className="min-w-0 truncate text-ink-0">
                  {p.email}{' '}
                  <span className="text-muted">
                    ({roleLabel(p.orgRole)}, {t('orgInvites.pendingExpires', { date: date(p.expiresAt) })})
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => void revoke(p.id)}
                  className="shrink-0 underline hover:text-ink-0"
                >
                  {t('orgInvites.revoke')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

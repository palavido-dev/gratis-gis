// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, MailPlus } from 'lucide-react';
import { useT } from '@/lib/i18n/locale-context';

interface ImportedPerson {
  id: string;
  hasAccount: boolean;
}

interface InviteResult {
  outcome: string;
  emailSent?: boolean;
}

/** One request invites at most this many people. */
const BATCH = 200;

/**
 * Shown above the user table while an import has left people who
 * cannot sign in: disabled, with no sign-in account. One button
 * creates their accounts, turns them on and sends the set-password
 * email. Renders nothing when nobody is waiting.
 */
export function ImportedPeoplePanel({ onInvited }: { onInvited: () => void }) {
  const t = useT();
  const [waiting, setWaiting] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/portal/admin/users/imported');
      if (!res.ok) return;
      const rows = (await res.json()) as ImportedPerson[];
      setWaiting(rows.filter((r) => !r.hasAccount).map((r) => r.id));
    } catch {
      /* the panel just stays hidden */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function inviteAll() {
    setBusy(true);
    setFailed(false);
    setNote(null);
    try {
      const results: InviteResult[] = [];
      for (let i = 0; i < waiting.length; i += BATCH) {
        const res = await fetch('/api/portal/admin/users/imported/invite', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: waiting.slice(i, i + BATCH) }),
        });
        if (!res.ok) throw new Error(String(res.status));
        results.push(...((await res.json()) as { results: InviteResult[] }).results);
      }
      const invited = results.filter((r) => r.outcome === 'invited').length;
      const noMail = results.filter((r) => r.emailSent === false).length;
      const parts = [
        t('adminUsers.importedResult', {
          invited,
          total: results.length,
          notInvited: results.length - invited,
        }),
      ];
      if (noMail > 0) parts.push(t('adminUsers.importedMailFailed', { count: noMail }));
      setNote(parts.join(' '));
      onInvited();
      await load();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  if (waiting.length === 0 && !note && !failed) return null;
  return (
    <div className="mb-3 rounded-md border border-border bg-surface-1 px-3 py-3 text-sm">
      {waiting.length > 0 ? (
        <>
          <div className="font-medium text-ink-1">{t('adminUsers.importedTitle')}</div>
          <p className="mt-1 text-xs text-muted">
            {t('adminUsers.importedBody', { count: waiting.length })}
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void inviteAll()}
            className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-medium text-accent-foreground shadow-card hover:opacity-90 disabled:opacity-60"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MailPlus className="h-3.5 w-3.5" />}
            {busy
              ? t('adminUsers.importedInviting')
              : t('adminUsers.importedInvite', { count: waiting.length })}
          </button>
        </>
      ) : null}
      {note ? <p role="status" className="mt-2 text-xs text-ink-2">{note}</p> : null}
      {failed ? (
        <p role="alert" className="mt-2 flex items-center gap-1 text-xs text-danger">
          <AlertTriangle className="h-3.5 w-3.5" />
          {t('adminUsers.importedFailed')}
        </p>
      ) : null}
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useRef, useState } from 'react';
import { useT } from '@/lib/i18n/locale-context';
import { Notice } from './sign-in-ui';

export interface DirectoryGroup {
  id: string;
  name: string;
}

type Reason = 'not_microsoft' | 'no_secret' | 'secret_rejected' | 'no_permission' | 'unavailable';

export type DirectoryAnswer =
  | { ok: true; groups: DirectoryGroup[]; next: string | null; permission: string }
  | { ok: false; reason: Reason; permission: string };

/** Which message key explains why no list came back. */
export function reasonKey(reason: Reason): string {
  switch (reason) {
    case 'no_secret':
      return 'adminSecurity.dgNoSecret';
    case 'no_permission':
      return 'adminSecurity.dgNoPermission';
    case 'secret_rejected':
      return 'adminSecurity.dgSecretRejected';
    default:
      return 'adminSecurity.dgUnavailable';
  }
}

/** The address for one page of the lookup. */
export function lookupUrl(alias: string, q: string, cursor: string | null): string {
  const p = new URLSearchParams();
  if (q.trim() !== '') p.set('q', q.trim());
  if (cursor) p.set('cursor', cursor);
  const qs = p.toString();
  return `/api/portal/admin/security/oidc/${encodeURIComponent(alias)}/directory-groups${qs ? `?${qs}` : ''}`;
}

/**
 * Pick Microsoft groups by name instead of pasting their IDs. The server looks the names up (the browser never
 * sees a secret or a token), a search box narrows a big directory, and "Show more" fetches the next page.
 */
export function DirectoryGroupPicker({
  alias,
  onPick,
  picked,
}: {
  alias: string;
  onPick: (group: DirectoryGroup) => void;
  /** Group IDs already in a row, shown as added. */
  picked: Set<string>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [groups, setGroups] = useState<DirectoryGroup[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reason, setReason] = useState<Reason | null>(null);
  const [loaded, setLoaded] = useState(false);
  const run = useRef(0);

  async function load(query: string, cursor: string | null) {
    const mine = ++run.current;
    setLoading(true);
    try {
      const res = await fetch(lookupUrl(alias, query, cursor));
      const body = (await res.json().catch(() => null)) as DirectoryAnswer | null;
      if (mine !== run.current) return;
      if (!res.ok || !body) {
        setReason('unavailable');
        return;
      }
      if (!body.ok) {
        setReason(body.reason);
        setGroups([]);
        setNext(null);
        return;
      }
      setReason(null);
      setGroups((prev) => (cursor ? [...prev, ...body.groups] : body.groups));
      setNext(body.next);
    } catch {
      if (mine === run.current) setReason('unavailable');
    } finally {
      if (mine === run.current) {
        setLoading(false);
        setLoaded(true);
      }
    }
  }

  // Search as the admin types, after a short pause.
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => void load(q, null), q === '' ? 0 : 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, alias]);

  if (!open) {
    return (
      <button type="button" className="text-accent underline" onClick={() => setOpen(true)}>
        {t('adminSecurity.dgButton')}
      </button>
    );
  }
  return (
    <div className="w-full basis-full space-y-2 rounded-md border border-border bg-surface-1 p-3">
      <div className="flex items-center gap-3">
        <input
          className="min-w-0 flex-1 rounded-md border border-border bg-surface-0 px-2 py-1.5 text-sm text-ink-0"
          aria-label={t('adminSecurity.dgSearch')}
          placeholder={t('adminSecurity.dgSearch')}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button type="button" className="text-accent underline" onClick={() => setOpen(false)}>
          {t('adminSecurity.dgHide')}
        </button>
      </div>
      {reason !== null ? (
        <Notice tone="warn">{t(reasonKey(reason), { permission: 'Group.ReadBasic.All' })}</Notice>
      ) : loading && groups.length === 0 ? (
        <p role="status" className="text-xs text-ink-1">{t('adminSecurity.dgLoading')}</p>
      ) : loaded && groups.length === 0 ? (
        <p className="text-xs text-ink-1">{t('adminSecurity.dgNone')}</p>
      ) : (
        <ul className="max-h-56 space-y-1 overflow-auto">
          {groups.map((g) => (
            <li key={g.id} className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate text-ink-0">{g.name}</span>
              {picked.has(g.id) ? (
                <span className="text-xs text-ink-1">{t('adminSecurity.dgAdded')}</span>
              ) : (
                <button type="button" className="text-accent underline" onClick={() => onPick(g)}>
                  {t('adminSecurity.dgPick')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {next !== null && reason === null ? (
        <button type="button" disabled={loading} className="text-accent underline disabled:opacity-50" onClick={() => void load(q, next)}>
          {t('adminSecurity.dgMore')}
        </button>
      ) : null}
      <p className="text-xs text-ink-1">{t('adminSecurity.dgHelp')}</p>
    </div>
  );
}

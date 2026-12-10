// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { Trash2 } from 'lucide-react';

export interface Connection {
  id: string;
  clientName: string;
  verified: boolean;
  redirectHosts: string[];
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  person?: string;
}

function when(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : 'never';
}

/** A list of assistant connections, each with a Disconnect button. */
export function ConnectionList({
  rows,
  busy,
  onDisconnect,
}: {
  rows: Connection[];
  busy: boolean;
  onDisconnect: (id: string) => void;
}) {
  if (rows.length === 0) return <p className="text-sm text-muted">Nothing is connected.</p>;
  return (
    <ul className="divide-y divide-border rounded-md border border-border bg-surface-1">
      {rows.map((c) => (
        <li key={c.id} className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 text-sm">
            <p className="font-medium text-ink-0">
              {c.clientName}
              {c.person ? <span className="font-normal text-muted"> for {c.person}</span> : null}
            </p>
            <p className="text-xs text-muted">
              Connected {when(c.createdAt)}. Last used {when(c.lastUsedAt)}.
              {c.scopes.includes('mcp:create') ? ' Can create new content.' : ''}
              {c.scopes.includes('mcp:edit') ? ' Can plan changes to existing data (you approve each one).' : ''}
              {!c.scopes.includes('mcp:create') && !c.scopes.includes('mcp:edit') ? ' Read only.' : ''}
              {c.verified ? '' : ` Name not confirmed, sends you back to ${c.redirectHosts.join(', ')}.`}
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => onDisconnect(c.id)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm text-ink-1 hover:bg-surface-2 disabled:opacity-60"
          >
            <Trash2 className="h-4 w-4" />
            Disconnect
          </button>
        </li>
      ))}
    </ul>
  );
}

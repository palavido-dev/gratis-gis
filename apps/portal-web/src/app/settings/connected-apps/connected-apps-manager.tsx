// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Check, Copy } from 'lucide-react';

import { ConnectionList, type Connection } from './connection-list';

export type { Connection } from './connection-list';

export interface ConnectorInfo {
  enabled: boolean;
  url: string | null;
  isAdmin: boolean;
}

/** The signed-in person's own assistant connections, and the address to connect with. */
export function ConnectedAppsManager({
  connector,
  mine,
}: {
  connector: ConnectorInfo | null;
  mine: Connection[];
}) {
  const router = useRouter();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = connector?.enabled === true ? connector.url : null;

  async function disconnect(id: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/portal/oauth/connections/${id}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
      });
      if (!res.ok) setError('That did not work. Try again.');
      else router.refresh();
    } catch {
      setError('Could not reach the portal. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!url) return;
    await navigator.clipboard.writeText(url);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="space-y-8">
      {error ? (
        <p role="alert" className="text-sm text-ink-1">
          {error}
        </p>
      ) : null}

      <section>
        <h2 className="text-lg font-semibold">Connect an assistant</h2>
        {url ? (
          <>
            <p className="mt-2 text-sm text-muted">
              In Claude or ChatGPT, add a custom connector and paste this address. You will be sent back here to
              approve it.
            </p>
            <div className="mt-3 flex items-center gap-2">
              <code className="flex-1 overflow-x-auto rounded-md border border-border bg-surface-2 px-3 py-2 text-sm">{url}</code>
              <button
                type="button"
                onClick={() => void copy()}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm text-ink-1 hover:bg-surface-2"
              >
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </>
        ) : (
          <p className="mt-2 text-sm text-muted">
            AI assistants cannot connect to this portal.{' '}
            {connector?.isAdmin ? (
              <>
                Turn it on under{' '}
                <Link href="/admin/ai" className="text-accent underline">
                  Admin, AI
                </Link>
                .
              </>
            ) : (
              'An administrator can turn this on.'
            )}
          </p>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">Your connections</h2>
        <ConnectionList rows={mine} busy={busy} onDisconnect={(id) => void disconnect(id)} />
      </section>

      {connector?.isAdmin && url ? (
        <p className="text-sm text-muted">
          Administrators turn assistant connections on or off, and see everyone's connections, under{' '}
          <Link href="/admin/ai" className="text-accent underline">
            Admin, AI
          </Link>
          .
        </p>
      ) : null}
    </div>
  );
}

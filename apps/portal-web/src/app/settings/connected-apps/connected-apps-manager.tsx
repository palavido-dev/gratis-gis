// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy, Trash2 } from 'lucide-react';

export interface ConnectorInfo {
  enabled: boolean;
  url: string | null;
  isAdmin: boolean;
  createEnabled?: boolean;
}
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

export function ConnectedAppsManager({
  connector,
  mine,
  all,
}: {
  connector: ConnectorInfo | null;
  mine: Connection[];
  all: Connection[];
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(connector?.enabled === true);
  const [url, setUrl] = useState(connector?.url ?? null);
  const [createEnabled, setCreateEnabled] = useState(connector?.createEnabled === true);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(path: string, init: RequestInit): Promise<Response | null> {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/portal${path}`, { ...init, headers: { 'content-type': 'application/json' } });
      if (!res.ok) {
        setError('That did not work. Try again.');
        return null;
      }
      return res;
    } catch {
      setError('Could not reach the portal. Try again.');
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function disconnect(id: string, admin: boolean) {
    const res = await call(`/oauth/${admin ? 'admin/' : ''}connections/${id}`, { method: 'DELETE' });
    if (res) router.refresh();
  }

  async function toggle(on: boolean) {
    const res = await call('/oauth/admin/settings', { method: 'PUT', body: JSON.stringify({ enabled: on }) });
    if (!res) return;
    const out = (await res.json()) as { enabled: boolean; url: string | null };
    setEnabled(out.enabled);
    setUrl(out.url);
    // Turning assistants off turns creating off with them (the portal checks both on every call).
    if (!out.enabled) setCreateEnabled(false);
    router.refresh();
  }

  async function toggleCreate(on: boolean) {
    const res = await call('/oauth/admin/create-setting', { method: 'PUT', body: JSON.stringify({ enabled: on }) });
    if (!res) return;
    const out = (await res.json()) as { createEnabled: boolean };
    setCreateEnabled(out.createEnabled);
    router.refresh();
  }

  async function copy() {
    if (!url) return;
    await navigator.clipboard.writeText(url);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  function list(rows: Connection[], admin: boolean) {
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
                {c.scopes.includes('mcp:create') ? ' Can create new content.' : ' Read only.'}
                {c.verified ? '' : ` Name not confirmed, sends you back to ${c.redirectHosts.join(', ')}.`}
              </p>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void disconnect(c.id, admin)}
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

  return (
    <div className="space-y-8">
      {error ? (
        <p role="alert" className="text-sm text-ink-1">
          {error}
        </p>
      ) : null}

      <section>
        <h2 className="text-lg font-semibold">Connect an assistant</h2>
        {enabled && url ? (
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
            {connector?.isAdmin ? 'Turn it on below to let people connect Claude, ChatGPT or another assistant.' : 'An administrator can turn this on.'}
          </p>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold">Your connections</h2>
        {list(mine, false)}
      </section>

      {connector?.isAdmin ? (
        <section>
          <h2 className="text-lg font-semibold">Administrators</h2>
          <label className="mt-3 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={enabled} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
            Allow people here to connect AI assistants (read only)
          </label>
          <p className="mt-1 text-xs text-muted">
            Turning this off disconnects every assistant right away. What an assistant reads is sent to the company that
            runs it, so check that matches your data policy before turning it on.
          </p>
          <label className="mt-4 flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={createEnabled}
              disabled={busy || !enabled}
              onChange={(e) => void toggleCreate(e.target.checked)}
            />
            Also allow assistants to create new content (layers, maps, dashboards, apps)
          </label>
          <p className="mt-1 text-xs text-muted">
            Off by default. Each person still has to allow it when they connect. Assistants can only make new items,
            never change or delete existing ones. New items are private unless shared with a group the person belongs
            to, are marked as made by an assistant, and every one is recorded in the audit log. Turning this off stops
            creating on the next call.
          </p>
          <h3 className="mb-3 mt-6 text-sm font-semibold">Everyone's connections</h3>
          {list(all, true)}
        </section>
      ) : null}
    </div>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy } from 'lucide-react';

import { ConnectionList, type Connection } from '../../settings/connected-apps/connection-list';

export interface ConnectorSettings {
  enabled: boolean;
  url: string | null;
  createEnabled?: boolean;
  editEnabled?: boolean;
}

/**
 * The org's switch for outside AI assistants (Claude, ChatGPT) that
 * people connect to read the portal as themselves. Off until an admin
 * turns it on. Also lists everyone's connections.
 */
export function AssistantConnections({
  initial,
  all,
}: {
  initial: ConnectorSettings;
  all: Connection[];
}) {
  const router = useRouter();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [url, setUrl] = useState(initial.url);
  const [createEnabled, setCreateEnabled] = useState(initial.createEnabled === true);
  const [editEnabled, setEditEnabled] = useState(initial.editEnabled === true);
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

  async function toggle(on: boolean) {
    const res = await call('/oauth/admin/settings', { method: 'PUT', body: JSON.stringify({ enabled: on }) });
    if (!res) return;
    const out = (await res.json()) as { enabled: boolean; url: string | null };
    setEnabled(out.enabled);
    setUrl(out.url);
    // Turning assistants off turns creating off with them (the portal checks both on every call).
    if (!out.enabled) {
      setCreateEnabled(false);
      setEditEnabled(false);
    }
    router.refresh();
  }

  async function toggleCreate(on: boolean) {
    const res = await call('/oauth/admin/create-setting', { method: 'PUT', body: JSON.stringify({ enabled: on }) });
    if (!res) return;
    const out = (await res.json()) as { createEnabled: boolean };
    setCreateEnabled(out.createEnabled);
    router.refresh();
  }

  async function toggleEdit(on: boolean) {
    const res = await call('/oauth/admin/edit-setting', { method: 'PUT', body: JSON.stringify({ enabled: on }) });
    if (!res) return;
    const out = (await res.json()) as { editEnabled: boolean };
    setEditEnabled(out.editEnabled);
    router.refresh();
  }

  async function disconnect(id: string) {
    const res = await call(`/oauth/admin/connections/${id}`, { method: 'DELETE' });
    if (res) router.refresh();
  }

  async function copy() {
    if (!url) return;
    await navigator.clipboard.writeText(url);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }

  return (
    <section className="mt-8 rounded-lg border border-border bg-surface-1 p-5" aria-label="Outside AI assistants">
      <h2 className="text-sm font-medium text-ink-0">Outside AI assistants (Claude, ChatGPT)</h2>
      <p className="mt-1 text-sm text-muted">
        Let people connect an assistant such as Claude or ChatGPT to this portal. It reads as the person who connects
        it and sees only what that person can see. It cannot change anything unless you allow creating or planning
        changes below. Off until you turn it on.
      </p>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-ink-1">
          {error}
        </p>
      ) : null}
      <label className="mt-4 flex items-center gap-2 text-sm">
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
        never change or delete existing ones. New items are private unless shared with a group the person belongs to,
        are marked as made by an assistant, and every one is recorded in the audit log. Turning this off stops creating
        on the next call. Turning it back on lets connections that were allowed to create earlier create again without
        asking the person again.
      </p>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={editEnabled}
          disabled={busy || !enabled}
          onChange={(e) => void toggleEdit(e.target.checked)}
        />
        Also allow assistants to plan changes to existing data
      </label>
      <p className="mt-1 text-xs text-muted">
        Off by default. Each person still has to allow it when they connect. An assistant can only plan a change: it
        writes nothing until the person who connected it opens the portal, sees exactly what would change and approves
        it, and an approved change can be undone. It works as that person, on layers where they may edit every row and where the layer's owner has turned on "Let assistants plan edits" in the layer settings.
        Every plan and every approval is recorded in the audit log. Turning this off stops planning on the next call. Plans already made stay until the person approves or cancels them.
      </p>
      {enabled && url ? (
        <div className="mt-4">
          <p className="text-sm text-muted">The address people paste into the assistant:</p>
          <div className="mt-2 flex items-center gap-2">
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
        </div>
      ) : null}
      {enabled ? (
        <div className="mt-6">
          <h3 className="mb-3 text-sm font-semibold">Everyone's connections</h3>
          <ConnectionList rows={all} busy={busy} onDisconnect={(id) => void disconnect(id)} />
        </div>
      ) : null}
    </section>
  );
}

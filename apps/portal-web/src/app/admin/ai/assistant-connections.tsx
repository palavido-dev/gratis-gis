// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy } from 'lucide-react';

import { useT } from '@/lib/i18n/locale-context';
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
  const t = useT();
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
        setError(t('assistantConnect.actionFailed'));
        return null;
      }
      return res;
    } catch {
      setError(t('assistantConnect.errNetwork'));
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
    <section className="mt-8 rounded-lg border border-border bg-surface-1 p-5" aria-label={t('assistantConnect.adminSectionLabel')}>
      <h2 className="text-sm font-medium text-ink-0">{t('assistantConnect.adminTitle')}</h2>
      <p className="mt-1 text-sm text-muted">
        {t('assistantConnect.adminIntro')}
      </p>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-ink-1">
          {error}
        </p>
      ) : null}
      <label className="mt-4 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
        {t('assistantConnect.adminAllowRead')}
      </label>
      <p className="mt-1 text-xs text-muted">
        {t('assistantConnect.adminAllowReadNote')}
      </p>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={createEnabled}
          disabled={busy || !enabled}
          onChange={(e) => void toggleCreate(e.target.checked)}
        />
        {t('assistantConnect.adminAllowCreate')}
      </label>
      <p className="mt-1 text-xs text-muted">
        {t('assistantConnect.adminAllowCreateNote')}
      </p>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={editEnabled}
          disabled={busy || !enabled}
          onChange={(e) => void toggleEdit(e.target.checked)}
        />
        {t('assistantConnect.adminAllowEdit')}
      </label>
      <p className="mt-1 text-xs text-muted">
        {t('assistantConnect.adminAllowEditNote')}
      </p>
      {enabled && url ? (
        <div className="mt-4">
          <p className="text-sm text-muted">{t('assistantConnect.adminAddress')}</p>
          <div className="mt-2 flex items-center gap-2">
            <code className="flex-1 overflow-x-auto rounded-md border border-border bg-surface-2 px-3 py-2 text-sm">{url}</code>
            <button
              type="button"
              onClick={() => void copy()}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border bg-surface-1 px-3 text-sm text-ink-1 hover:bg-surface-2"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              {copied ? t('assistantConnect.copied') : t('assistantConnect.copy')}
            </button>
          </div>
        </div>
      ) : null}
      {enabled ? (
        <div className="mt-6">
          <h3 className="mb-3 text-sm font-semibold">{t('assistantConnect.adminEveryone')}</h3>
          <ConnectionList rows={all} busy={busy} onDisconnect={(id) => void disconnect(id)} />
        </div>
      ) : null}
    </section>
  );
}

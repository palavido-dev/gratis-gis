// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';

import { apiFetch } from '@/lib/api';
import { ConnectedAppsManager, type Connection, type ConnectorInfo } from './connected-apps-manager';

export const metadata = { title: 'Connected apps' };
export const dynamic = 'force-dynamic';

async function load<T>(path: string, fallback: T): Promise<T> {
  try {
    return await apiFetch<T>(path);
  } catch {
    return fallback;
  }
}

/** /settings/connected-apps: the AI assistants connected to this account. */
export default async function ConnectedAppsPage() {
  const connector = await load<ConnectorInfo | null>('/api/oauth/connector', null);
  const mine = await load<Connection[]>('/api/oauth/connections', []);
  const all = connector?.isAdmin ? await load<Connection[]>('/api/oauth/admin/connections', []) : [];

  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-10">
      <header className="mb-8">
        <Link href="/profile" className="inline-flex items-center gap-1 text-xs text-muted hover:text-ink-0">
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to profile
        </Link>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Connected apps</h1>
        <p className="mt-2 max-w-2xl text-sm text-muted">
          AI assistants such as Claude or ChatGPT that you have allowed to read this portal as you. They see what you
          can see and cannot change anything. You can disconnect one at any time.
        </p>
      </header>
      <ConnectedAppsManager connector={connector} mine={mine} all={all} />
    </div>
  );
}

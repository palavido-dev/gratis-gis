// SPDX-License-Identifier: AGPL-3.0-or-later
import Link from 'next/link';
import { LogIn } from 'lucide-react';
import { BrandMark } from '@/components/brand-mark';
import { hasSession } from '@/lib/api';
import { t } from '@/lib/i18n';
import { getServerLocale } from '@/lib/i18n/server';

/**
 * Page frame for the open data pages. A signed-in visitor already has
 * the app shell around the page; a visitor with no session gets a plain
 * top bar so the page reads on its own, from a search result or a link.
 */
export async function OpenShell({ children }: { children: React.ReactNode }) {
  const locale = await getServerLocale();
  const signedIn = await hasSession();
  return (
    <div className="flex min-h-screen flex-col bg-surface-0">
      {!signedIn ? (
        <header className="flex h-14 items-center justify-between border-b border-border bg-surface-1 px-6">
          <Link href="/" className="flex items-center gap-2">
            <BrandMark size={26} />
            <span className="text-base font-semibold tracking-tight">GratisGIS</span>
          </Link>
          <Link
            href="/signin"
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90"
          >
            <LogIn className="h-4 w-4" />
            {t('nav.signIn', undefined, locale)}
          </Link>
        </header>
      ) : null}
      <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">{children}</main>
    </div>
  );
}

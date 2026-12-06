// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { LogIn } from 'lucide-react';

import { BrandWordmark } from './brand-mark';
import { useT } from '@/lib/i18n/locale-context';
import { staleSignInHref } from '@/lib/stale-sign-in-paths';

/** The regular signed-out header for a page whose session expired. */
export function StaleSignInBar({ pathname }: { pathname: string }) {
  const t = useT();
  return (
    <header className="flex h-[calc(3.5rem+env(safe-area-inset-top))] items-center justify-between border-b border-border bg-surface-1 px-4 pt-[env(safe-area-inset-top)]">
      <Link href="/" className="flex items-center gap-2">
        <BrandWordmark markSize={26} />
      </Link>
      <Link
        href={staleSignInHref(pathname)}
        className="inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground hover:opacity-90"
      >
        <LogIn className="h-4 w-4" />
        {t('nav.signIn')}
      </Link>
    </header>
  );
}

/** Floating Sign in for full-screen runtimes that own their whole viewport. */
export function StaleSignInFloating({ pathname }: { pathname: string }) {
  const t = useT();
  return (
    <Link
      href={staleSignInHref(pathname)}
      className="fixed right-3 top-[max(0.75rem,env(safe-area-inset-top))] z-50 inline-flex h-9 items-center gap-1.5 rounded-md bg-accent px-3 text-sm font-medium text-accent-foreground shadow-md hover:opacity-90"
    >
      <LogIn className="h-4 w-4" />
      {t('nav.signIn')}
    </Link>
  );
}

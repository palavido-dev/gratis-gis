// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

import { useT } from '@/lib/i18n/locale-context';

/**
 * The web address and embed sites used to be on this page. An old link
 * that points at one of them goes to the Addresses page, and everyone else
 * gets a one-line note saying where they went.
 */
export function OldAddressLinks() {
  const t = useT();
  const router = useRouter();
  useEffect(() => {
    const hash = window.location.hash;
    if (hash === '#embed-sites' || hash === '#custom-domains') router.replace(`/admin/addresses${hash}`);
  }, [router]);
  return (
    <p className="mb-4 text-sm text-ink-1">
      {t('adminSignIn.addressesMoved')}{' '}
      <Link href="/admin/addresses" className="text-accent underline">
        {t('adminSignIn.addressesMovedGo')}
      </Link>
    </p>
  );
}

// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

/** Where the items list last was (its scope, search and type filters). */
export const LAST_ITEMS_URL_KEY = 'gg:lastItemsUrl';

/**
 * The "Back to items" link on an item page. It returns to the list the
 * person came from, with its scope, search text and type filters, not
 * to the bare default list. A direct link, or a new tab, has nothing
 * remembered and falls back to /items.
 */
export function ItemsBackLink({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const [href, setHref] = useState('/items');
  useEffect(() => {
    try {
      const saved = window.sessionStorage.getItem(LAST_ITEMS_URL_KEY);
      // Only ever a path on this site, never an arbitrary address.
      if (saved && /^\/items(\?[^#]*)?$/.test(saved)) setHref(saved);
    } catch {
      /* storage unavailable: keep the default */
    }
  }, []);
  return (
    <Link href={href} className={className}>
      {children}
    </Link>
  );
}

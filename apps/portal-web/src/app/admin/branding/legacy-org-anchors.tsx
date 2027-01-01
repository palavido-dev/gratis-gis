// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * The organization name, time zone and default basemap moved to
 * Organization settings. An old link or bookmark that still points at
 * them on this page carries on to the new one.
 */
const MOVED = new Set(['#org-name', '#org-time-zone', '#org-default-basemap']);

export function LegacyOrgAnchors() {
  const router = useRouter();
  useEffect(() => {
    const hash = window.location.hash;
    if (MOVED.has(hash)) router.replace(`/admin/organization${hash}`);
  }, [router]);
  return null;
}

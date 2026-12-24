// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';

/**
 * The way into Restore to a time from a data layer's page. It shows only
 * when the server says the feature is on and the person may use it (the
 * layer's owner or an admin); for everyone else it renders nothing, so the
 * feature stays out of sight until it is switched on.
 */
export function RestoreEntry({ itemId, layerId }: { itemId: string; layerId: string }) {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(
          `/api/portal/items/${itemId}/layers/${encodeURIComponent(layerId)}/restore/available`,
        );
        if (!cancelled && res.ok) setAvailable(true);
      } catch {
        /* stays hidden */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [itemId, layerId]);

  if (!available) return null;
  return (
    <section className="mb-6 rounded-md border border-border bg-surface-1 px-3 py-2">
      <Link
        href={`/items/${itemId}/restore?layer=${encodeURIComponent(layerId)}`}
        className="flex items-center justify-between gap-2 text-sm hover:text-accent"
      >
        <span className="inline-flex items-center gap-2">
          <RotateCcw className="h-3.5 w-3.5 text-muted" />
          <span className="text-2xs font-medium uppercase tracking-wide text-muted">
            Restore to a time
          </span>
        </span>
        <span className="text-xs text-muted">
          Put records back after a mistake, then undo it if you need to
        </span>
      </Link>
    </section>
  );
}

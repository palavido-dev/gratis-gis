// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';

import { formatBytes } from '@/lib/format-bytes';
import { useT } from '@/lib/i18n/locale-context';
import { storageBar } from '@/lib/storage-limit';

interface StorageUsageResponse {
  limit?: { usedBytes: number; limitBytes: number | null };
}

/**
 * How much of the organization's storage limit is used. Shown only
 * when the org has a limit (multi-tenant hosting); on a self-hosted
 * install the usage endpoint reports none and nothing is drawn.
 */
export function StorageUsageBar() {
  const t = useT();
  const [used, setUsed] = useState<number | null>(null);
  const [limit, setLimit] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch('/api/portal/admin/storage-usage');
        if (!res.ok) return;
        const body = (await res.json()) as StorageUsageResponse;
        const lim = body.limit?.limitBytes ?? null;
        if (!cancelled && lim !== null && lim > 0) {
          setUsed(body.limit?.usedBytes ?? 0);
          setLimit(lim);
        }
      } catch {
        /* the bar stays hidden */
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  if (used === null || limit === null) return null;
  const bar = storageBar(used, limit);
  const fillClass =
    bar.tone === 'full' ? 'bg-danger' : bar.tone === 'nearly' ? 'bg-warn' : 'bg-accent';
  return (
    <section
      className="mb-8 max-w-xl rounded-md border border-border bg-surface-1 p-4 shadow-card"
      aria-label={t('storageLimit.title')}
    >
      <h2 className="text-sm font-semibold">{t('storageLimit.title')}</h2>
      <div
        role="progressbar"
        aria-label={t('storageLimit.barLabel')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={bar.fill}
        className="mt-2 h-2 w-full overflow-hidden rounded bg-surface-2"
      >
        <div className={`h-full ${fillClass}`} style={{ width: `${bar.fill}%` }} />
      </div>
      <p className="mt-1 text-xs text-muted">
        {t('storageLimit.usage', {
          used: formatBytes(used),
          limit: formatBytes(limit),
          percent: bar.percent,
        })}
      </p>
      {bar.tone !== 'ok' ? (
        <p
          className={`mt-2 text-sm ${bar.tone === 'full' ? 'text-danger' : 'text-ink-1'}`}
          role="status"
        >
          {t(bar.tone === 'full' ? 'storageLimit.full' : 'storageLimit.nearly')}
        </p>
      ) : null}
    </section>
  );
}

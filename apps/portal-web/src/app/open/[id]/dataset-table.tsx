// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { useLocale, useT } from '@/lib/i18n/locale-context';
import type { SupportedLocale } from '@/lib/i18n/locales';
import { mapAnswerText } from '@/lib/map-answer-text';

interface Col {
  name: string;
  label: string;
}

const ROWS = 25;

/** The first rows of a layer, read through the public feature route. */
export function DatasetTable({
  itemId,
  layerId,
  columns,
}: {
  itemId: string;
  layerId: string;
  columns: Col[];
}) {
  const t = useT();
  const locale = useLocale();
  const [rows, setRows] = useState<Array<Record<string, unknown>> | null>(null);
  const [failed, setFailed] = useState(false);
  const shown = columns.slice(0, 8);

  useEffect(() => {
    let live = true;
    setRows(null);
    setFailed(false);
    fetch(
      `/api/portal/items/${encodeURIComponent(itemId)}/layers/${encodeURIComponent(layerId)}/features-page?limit=${ROWS}`,
    )
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as {
          features?: Array<{ properties?: Record<string, unknown> }>;
        };
        if (live) setRows((body.features ?? []).map((f) => f.properties ?? {}));
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [itemId, layerId]);

  if (failed) return <p className="text-sm text-muted">{t('openData.tableFailed')}</p>;
  if (rows === null) return <p className="text-sm text-muted">{t('openData.loading')}</p>;
  if (rows.length === 0) return <p className="text-sm text-muted">{t('openData.noRows')}</p>;
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full text-sm">
        <thead className="bg-surface-2 text-left text-xs uppercase tracking-wide text-muted">
          <tr>
            {shown.map((c) => (
              <th key={c.name} className="whitespace-nowrap px-3 py-2 font-medium">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-t border-border">
              {shown.map((c) => (
                <td key={c.name} className="max-w-xs truncate px-3 py-1.5">
                  {formatCell(row[c.name], locale)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="border-t border-border px-3 py-2 text-xs text-muted">
        {t('openData.firstRows', { count: rows.length })}
        {columns.length > shown.length
          ? ` ${t('openData.moreColumns', { count: columns.length - shown.length })}`
          : ''}
      </p>
    </div>
  );
}

function formatCell(v: unknown, locale: SupportedLocale): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return mapAnswerText(v, undefined, locale) ?? JSON.stringify(v);
  return String(v);
}

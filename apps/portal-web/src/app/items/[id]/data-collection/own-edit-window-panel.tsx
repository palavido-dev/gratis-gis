// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { Clock } from 'lucide-react';
import type { DataCollectionData } from '@gratis-gis/shared-types';
import { resolveOwnEditWindow } from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { patchCollectionData } from './patch-collection-data';

/** The stored value for "never": a collector cannot edit after submitting. */
const NEVER = 'none';
/** No limit, the default: the setting is left out of the stored data. */
const UNLIMITED = 'unlimited';

const PRESETS: Array<{ value: string; key: string }> = [
  { value: UNLIMITED, key: 'ownEditWindow.unlimited' },
  { value: NEVER, key: 'ownEditWindow.never' },
  { value: 'P1D', key: 'ownEditWindow.d1' },
  { value: 'P7D', key: 'ownEditWindow.d7' },
  { value: 'P30D', key: 'ownEditWindow.d30' },
  { value: 'P90D', key: 'ownEditWindow.d90' },
  { value: 'P1Y', key: 'ownEditWindow.y1' },
];

/**
 * How long a collector may still change a record they submitted
 * (`DataCollectionData.ownEditWindow`, #973). The server enforces it
 * from the time it received the record; this is only the setting.
 */
export function OwnEditWindowPanel({
  itemId,
  data,
  canEdit,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
}) {
  const t = useT();
  const stored = resolveOwnEditWindow(data);
  const [value, setValue] = useState<string>(
    stored === undefined ? UNLIMITED : stored === null ? NEVER : stored,
  );
  const [saving, setSaving] = useState(false);
  const isPreset = PRESETS.some((p) => p.value === value);

  async function save(next: string) {
    const prev = value;
    setValue(next);
    setSaving(true);
    try {
      const res = await patchCollectionData(itemId, {
        ownEditWindow:
          next === UNLIMITED ? undefined : next === NEVER ? null : next,
      });
      if (!res.ok) {
        setValue(prev);
        toast.error(t('ownEditWindow.saveFailed', { status: res.status }));
        return;
      }
      toast.success(t('ownEditWindow.saved'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <Clock className="h-3.5 w-3.5" />
        {t('ownEditWindow.title')}
      </h3>
      <p className="mb-3 text-xs text-muted">{t('ownEditWindow.intro')}</p>
      <label
        htmlFor="own-edit-window"
        className="mb-1 block text-2xs font-medium uppercase tracking-wide text-muted"
      >
        {t('ownEditWindow.label')}
      </label>
      <select
        id="own-edit-window"
        value={value}
        disabled={!canEdit || saving}
        onChange={(e) => void save(e.target.value)}
        className="h-9 w-full max-w-xs rounded-md border border-border bg-surface-1 px-2 text-sm focus:border-accent focus:outline-hidden focus:ring-2 focus:ring-accent/30 disabled:opacity-60"
      >
        {PRESETS.map((p) => (
          <option key={p.value} value={p.value}>
            {t(p.key)}
          </option>
        ))}
        {isPreset ? null : (
          <option value={value}>{t('ownEditWindow.custom', { value })}</option>
        )}
      </select>
    </section>
  );
}

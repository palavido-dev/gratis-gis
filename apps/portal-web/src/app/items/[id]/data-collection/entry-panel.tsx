// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { LayoutList } from 'lucide-react';
import type { CollectionEntry, DataCollectionData } from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { patchCollectionData } from './patch-collection-data';
import { SavedMark, useSavedFlash } from './saved-mark';

/**
 * How the collection opens in the field apps (`entry`): the map, the
 * form list, or automatic. The apps read it; this is only the setting.
 * A collection with no map can only open with the form list.
 */
export function EntryPanel({
  itemId,
  data,
  canEdit,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
}) {
  const t = useT();
  const hasMap = typeof data.mapId === 'string' && data.mapId.length > 0;
  const [value, setValue] = useState<CollectionEntry>(data.entry ?? 'auto');
  const [saving, setSaving] = useState(false);
  const [savedName, flash] = useSavedFlash();

  async function save(next: CollectionEntry) {
    const prev = value;
    setValue(next);
    setSaving(true);
    try {
      const res = await patchCollectionData(itemId, { entry: next });
      if (!res.ok) {
        setValue(prev);
        toast.error(t('collectionEntry.saveFailed', { status: res.status }));
        return;
      }
      flash();
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <LayoutList className="h-3.5 w-3.5" />
        {t('collectionEntry.title')}
      </h3>
      {hasMap ? <p className="mb-3 text-xs text-muted">{t('collectionEntry.intro')}</p> : null}
      {hasMap ? (
        <label className="flex items-center gap-3 text-sm">
          <span className="text-ink-1">{t('collectionEntry.label')}</span>
          <select
            value={value}
            disabled={!canEdit || saving}
            onChange={(e) => void save(e.target.value as CollectionEntry)}
            className="h-9 rounded-md border border-border bg-surface-0 px-2 text-sm"
          >
            <option value="auto">{t('collectionEntry.auto')}</option>
            <option value="map">{t('collectionEntry.map')}</option>
            <option value="form">{t('collectionEntry.form')}</option>
          </select>
          <SavedMark show={savedName !== null} />
        </label>
      ) : (
        <p className="text-xs text-muted">{t('collectionEntry.mapNeedsMap')}</p>
      )}
    </section>
  );
}

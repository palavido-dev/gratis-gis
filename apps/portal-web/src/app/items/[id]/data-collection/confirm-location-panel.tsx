// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useState } from 'react';
import { MapPin } from 'lucide-react';
import type { DataCollectionData } from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { patchCollectionData } from './patch-collection-data';
import { SavedMark, useSavedFlash } from './saved-mark';

/**
 * Whether the Android and iOS field apps show the map at a new point
 * after it is captured, so the person can confirm or nudge it before
 * saving (`confirmLocation`). Off unless ticked.
 */
export function ConfirmLocationPanel({
  itemId,
  data,
  canEdit,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
}) {
  const t = useT();
  const [on, setOn] = useState(data.confirmLocation === true);
  const [saving, setSaving] = useState(false);
  const [savedName, flash] = useSavedFlash();

  async function toggle(next: boolean) {
    const before = on;
    setOn(next);
    setSaving(true);
    const res = await patchCollectionData(itemId, {
      confirmLocation: next ? true : undefined,
    });
    setSaving(false);
    if (!res.ok) {
      setOn(before);
      toast.error(t('confirmLocation.saveFailed', { status: res.status }));
      return;
    }
    flash();
  }

  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <MapPin className="h-3.5 w-3.5" />
        {t('confirmLocation.title')}
      </h3>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={on}
          disabled={!canEdit || saving}
          onChange={(e) => void toggle(e.target.checked)}
        />
        <span>
          <span className="text-ink-1">{t('confirmLocation.label')}</span>
          <SavedMark show={savedName !== null} />
          <span className="mt-1 block text-xs text-muted">{t('confirmLocation.hint')}</span>
        </span>
      </label>
    </section>
  );
}

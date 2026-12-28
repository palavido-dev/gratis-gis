// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import { Network } from 'lucide-react';
import type { DataCollectionData, Item } from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { patchCollectionData } from './patch-collection-data';
import { SavedMark, useSavedFlash } from './saved-mark';

/**
 * The utility network the field apps trace on this collection's map
 * (`networkId`). Off unless one is chosen. Only networks this person can
 * see are offered.
 */
export function NetworkPanel({
  itemId,
  data,
  canEdit,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
}) {
  const t = useT();
  const [value, setValue] = useState(data.networkId ?? '');
  const [networks, setNetworks] = useState<Pick<Item, 'id' | 'title'>[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedName, flash] = useSavedFlash();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/portal/items?type=network');
        if (!res.ok) {
          toast.error(t('collectionNetwork.loadFailed', { status: res.status }));
          if (!cancelled) setNetworks([]);
          return;
        }
        const items = (await res.json()) as Item[];
        if (!cancelled) setNetworks(items.map((i) => ({ id: i.id, title: i.title })));
      } catch {
        if (!cancelled) setNetworks([]);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function choose(next: string) {
    const before = value;
    setValue(next);
    setSaving(true);
    const res = await patchCollectionData(itemId, { networkId: next || undefined });
    setSaving(false);
    if (!res.ok) {
      setValue(before);
      toast.error(t('collectionNetwork.saveFailed', { status: res.status }));
      return;
    }
    flash();
  }

  // A saved network this person cannot list still shows, so it is not silently dropped on save.
  const options = networks ?? [];
  const known = options.some((n) => n.id === value);
  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <Network className="h-3.5 w-3.5" />
        {t('collectionNetwork.title')}
      </h3>
      <label className="block text-sm">
        <span className="text-ink-1">{t('collectionNetwork.label')}</span>
        <SavedMark show={savedName !== null} />
        <select
          className="mt-1 block w-full rounded-md border border-border bg-surface px-2 py-1 text-sm"
          value={value}
          disabled={!canEdit || saving || networks === null}
          onChange={(e) => void choose(e.target.value)}
        >
          <option value="">{t('collectionNetwork.none')}</option>
          {value && !known ? <option value={value}>{value}</option> : null}
          {options.map((n) => (
            <option key={n.id} value={n.id}>
              {n.title}
            </option>
          ))}
        </select>
        <span className="mt-1 block text-xs text-muted">
          {networks && networks.length === 0 ? t('collectionNetwork.empty') : t('collectionNetwork.hint')}
        </span>
      </label>
    </section>
  );
}

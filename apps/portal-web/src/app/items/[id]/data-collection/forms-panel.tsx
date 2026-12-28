// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { FileText } from 'lucide-react';
import { boundFormFor, layerFormRef } from '@gratis-gis/shared-types';
import type { DataCollectionData, DataCollectionFormBinding, Item } from '@gratis-gis/shared-types';
import { toast } from '@/lib/toast';
import { useT } from '@/lib/i18n/locale-context';
import { patchCollectionData } from './patch-collection-data';
import { SavedMark, useSavedFlash } from './saved-mark';

type FormName = { title: string } | 'unavailable';

/**
 * The form each layer collects with: the form bound to it, by name, or the one made from the layer's fields.
 * A bound form that cannot be found says so instead of showing an id. The owner can preview a form, change
 * it, or go back to the layer's own fields. Saves as soon as a form is chosen.
 */
export function FormsPanel({
  itemId,
  data,
  canEdit,
  layers,
}: {
  itemId: string;
  data: DataCollectionData;
  canEdit: boolean;
  /** The layers the collection uses: title and the layer key a binding is stored under ('' when it has none). */
  layers: Array<{ ref: string; title: string }>;
}) {
  const t = useT();
  const rows = layers.map((l) => ({
    ...l,
    id: l.ref.split('|')[0] ?? '',
    key: l.ref.split('|')[1] ?? '',
  }));
  // The older binding is saved under the layer's key alone, so two layers with the same key share it.
  const keyCount = new Map<string, number>();
  for (const r of rows) if (r.key) keyCount.set(r.key, (keyCount.get(r.key) ?? 0) + 1);
  const sharedKeys = new Set([...keyCount].filter(([, n]) => n > 1).map(([k]) => k));
  const [saved, setSaved] = useState<Pick<DataCollectionData, 'formBindings' | 'layerForms'>>({
    formBindings: data.formBindings ?? {},
    layerForms: data.layerForms ?? {},
  });
  const [names, setNames] = useState<Record<string, FormName>>({});
  const [forms, setForms] = useState<Array<Pick<Item, 'id' | 'title'>> | null>(null);
  const [changing, setChanging] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedName, flash] = useSavedFlash();
  const boundIds = [
    ...new Set(
      [
        ...Object.values(saved.formBindings ?? {}).map((b) => b.formItemId),
        ...Object.values(saved.layerForms ?? {}).map((b) => b.formItemId),
      ].filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  ];
  const boundKey = boundIds.join(',');

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const next: Record<string, FormName> = {};
      await Promise.all(
        boundIds.map(async (id) => {
          try {
            const res = await fetch(`/api/portal/items/${id}`);
            if (!res.ok) {
              next[id] = 'unavailable';
              return;
            }
            const item = (await res.json()) as Item;
            next[id] =
              item.type === 'form' && !('deletedAt' in item && item.deletedAt)
                ? { title: item.title }
                : 'unavailable';
          } catch {
            next[id] = 'unavailable';
          }
        }),
      );
      if (!cancelled) setNames(next);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boundKey]);

  async function openChange(key: string) {
    setChanging(key);
    if (forms !== null) return;
    try {
      const res = await fetch('/api/portal/items?type=form&limit=1000');
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as Item[] | { items?: Item[] };
      const list = Array.isArray(body) ? body : (body.items ?? []);
      setForms(list.map((i) => ({ id: i.id, title: i.title })));
    } catch {
      toast.error(t('collectorAccess.formsLoadFailed'));
      setForms([]);
    }
  }

  async function choose(layerRef: string, formItemId: string) {
    const before = saved;
    const [layerId = '', key = ''] = layerRef.split('|');
    setSaving(true);
    // Start from what is saved now, so a change someone else made to another layer's form is kept.
    let latest = saved;
    try {
      const res = await fetch(`/api/portal/items/${itemId}`);
      if (res.ok) {
        const fresh = (await res.json()) as Item;
        const d = (fresh.data as DataCollectionData | null) ?? ({} as DataCollectionData);
        latest = { formBindings: d.formBindings ?? {}, layerForms: d.layerForms ?? {} };
      }
    } catch {
      // Fall back to what this page loaded.
    }
    const layerForms = { ...(latest.layerForms ?? {}) };
    const formBindings = { ...(latest.formBindings ?? {}) };
    const refKey = layerFormRef(layerId, key);
    // The layer's own entry. "No custom form" is written as an explicit null only where the older entry for
    // this key would otherwise apply.
    if (!layerId) {
      // No layer to name (the page could not list them): only the older entry by key can be changed.
    } else if (formItemId) layerForms[refKey] = { formItemId };
    else if (formBindings[key]) layerForms[refKey] = { formItemId: null };
    else delete layerForms[refKey];
    // The older map, by layer key, is read by phones that have not updated yet. Where no other layer shares the
    // key, keep it in step so they show the right form; where one does, leave it as it is (set it only when empty).
    if (!sharedKeys.has(key)) {
      if (formItemId) formBindings[key] = { formItemId };
      else delete formBindings[key];
    } else if (formItemId && !formBindings[key]) {
      formBindings[key] = { formItemId };
    }
    const next = { formBindings, layerForms };
    setSaved(next);
    const res = await patchCollectionData(itemId, {
      formBindings: Object.keys(formBindings).length > 0 ? formBindings : undefined,
      layerForms: Object.keys(layerForms).length > 0 ? layerForms : undefined,
    });
    setSaving(false);
    if (!res.ok) {
      setSaved(before);
      toast.error(t('collectorAccess.saveFailed'));
      return;
    }
    setChanging(null);
    flash(layerRef);
  }

  if (rows.length === 0) return null;
  return (
    <section className="rounded-md border border-border bg-surface-1 p-4">
      <h3 className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted">
        <FileText className="h-3.5 w-3.5" />
        {t('collectorAccess.formsTitle')}
      </h3>
      <ul className="divide-y divide-border text-sm">
        {rows.map((r) => {
          const boundId = r.key ? boundFormFor(saved, r.id, r.key) : null;
          const bound = boundId ? { formItemId: boundId } : undefined;
          const name = bound ? names[bound.formItemId] : undefined;
          // Still on the older binding that every layer with this key shares: say so until it is chosen here.
          const usesSharedBinding =
            !!r.key &&
            sharedKeys.has(r.key) &&
            !saved.layerForms?.[layerFormRef(r.id, r.key)] &&
            !!saved.formBindings?.[r.key];
          return (
            <li key={r.ref} className="py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <div className="min-w-0">
                  <span className="font-medium text-ink-0">{r.title}</span>
                  <span className="ml-2 text-xs text-muted">
                    {bound
                      ? name === undefined
                        ? ''
                        : name === 'unavailable'
                          ? t('collectorAccess.formsUnavailable')
                          : name.title
                      : t('collectorAccess.formsFromFields')}
                  </span>
                  <SavedMark show={savedName === r.ref} />
                  {usesSharedBinding ? (
                    <span className="mt-0.5 block text-2xs text-muted">
                      {t('collectorAccess.formsSharedKey')}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-3 text-xs">
                  {bound && name !== undefined && name !== 'unavailable' ? (
                    <Link
                      href={`/items/${bound.formItemId}`}
                      className="text-accent hover:underline"
                    >
                      {t('collectorAccess.formsPreview')}
                    </Link>
                  ) : null}
                  {canEdit && r.key ? (
                    <button
                      type="button"
                      onClick={() => void openChange(r.ref)}
                      className="text-accent hover:underline"
                    >
                      {t('collectorAccess.formsChange')}
                    </button>
                  ) : null}
                </div>
              </div>
              {changing === r.ref && (
                <select
                  aria-label={t('collectorAccess.formsChoose', { layer: r.title })}
                  className="mt-2 h-9 w-full max-w-md rounded-md border border-border bg-surface-1 px-2 text-sm"
                  value={bound?.formItemId ?? ''}
                  disabled={saving || forms === null}
                  onChange={(e) => void choose(r.ref, e.target.value)}
                >
                  <option value="">{t('collectorAccess.formsUseFields')}</option>
                  {bound && !(forms ?? []).some((f) => f.id === bound.formItemId) ? (
                    <option value={bound.formItemId} disabled>
                      {t('collectorAccess.formsUnavailable')}
                    </option>
                  ) : null}
                  {(forms ?? []).map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.title}
                    </option>
                  ))}
                </select>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

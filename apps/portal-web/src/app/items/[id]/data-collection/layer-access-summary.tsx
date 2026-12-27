// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import { Layers } from 'lucide-react';
import { resolveCollectorAccess, type CollectorActions } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';

export type LayerAccessState = 'crews' | 'view-only' | 'retick' | 'waiting' | 'own';

export interface LayerAccessSummaryData {
  rows: Array<{ ref: string; title: string; state: LayerAccessState; ownEditors: number }>;
  hidden: number;
}

/** What the saved collector setting lets crews do, as one of the four actions. */
export function collectorActionsOf(data: unknown): CollectorActions {
  const a = resolveCollectorAccess(data as { collectorAccess?: unknown } | null);
  return a.canDelete ? 'add-edit-delete' : a.canEdit ? 'add-edit' : a.canAdd ? 'add' : 'none';
}

const CREWS_KEY: Record<CollectorActions, string> = {
  none: 'collectorAccess.stateOwn',
  add: 'collectorAccess.crewsAdd',
  'add-edit': 'collectorAccess.crewsAddEdit',
  'add-edit-delete': 'collectorAccess.crewsAddEditDelete',
};

/**
 * What crews can do on each layer the collection uses, as the server reads it for the write check: lent
 * from the owner's right, view only, waiting for a tick or for the owner, or nothing lent. Shown to the
 * people who manage the collection, above the settings that decide it.
 */
export function LayerAccessSummary({
  summary,
  actions,
}: {
  summary: LayerAccessSummaryData;
  actions: CollectorActions;
}) {
  const t = useT();
  const stateText = (s: LayerAccessState) =>
    s === 'crews'
      ? t(CREWS_KEY[actions])
      : s === 'view-only'
        ? t('collectorAccess.stateViewOnly')
        : s === 'retick'
          ? t('collectorAccess.stateRetick')
          : s === 'waiting'
            ? t('collectorAccess.stateWaiting')
            : t('collectorAccess.stateOwn');
  return (
    <section className="rounded-md border border-border bg-surface-1 p-4" aria-labelledby="layer-access-title">
      <h3
        id="layer-access-title"
        className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted"
      >
        <Layers className="h-3.5 w-3.5" />
        {t('collectorAccess.layerSummaryTitle')}
      </h3>
      <p className="mb-3 text-xs text-muted">{t('collectorAccess.layerSummaryIntro')}</p>
      <ul className="divide-y divide-border text-sm">
        {summary.rows.map((r) => (
          <li key={r.ref} className="py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <span className="font-medium text-ink-0">{r.title}</span>
              <span
                className={
                  r.state === 'crews'
                    ? 'text-xs font-medium text-ink-0'
                    : r.state === 'own'
                      ? 'text-xs text-muted'
                      : 'text-xs text-warn'
                }
              >
                {stateText(r.state)}
              </span>
            </div>
            {r.ownEditors > 0 && (
              <p className="mt-0.5 text-2xs text-muted">{t('collectorAccess.ownEditors', { count: r.ownEditors })}</p>
            )}
          </li>
        ))}
      </ul>
      {summary.hidden > 0 && (
        <p className="mt-2 text-2xs text-muted">{t('collectorAccess.summaryHidden', { count: summary.hidden })}</p>
      )}
    </section>
  );
}

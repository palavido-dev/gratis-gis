// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { resolveCollectorAccess, type CollectorActions } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';

export type LayerAccessState = 'crews' | 'view-only' | 'retick' | 'waiting' | 'own';

export interface LayerAccessSummaryData {
  rows: Array<{ ref: string; title: string; state: LayerAccessState; ownEditors: number; shape: boolean }>;
  hidden: number;
  hasShape: boolean;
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
 * What crews can do on each layer the collection uses, as the server reads it for the write check. A view
 * only layer is an ordinary choice and reads calmly; only a layer whose editing is paused is marked, with the
 * reason. Shown inside the settings that decide it, to the people who manage the collection.
 */
export function LayerAccessSummary({
  summary,
  actions,
  mapId,
}: {
  summary: LayerAccessSummaryData;
  actions: CollectorActions;
  mapId?: string | undefined;
}) {
  const t = useT();
  const stateText = (s: LayerAccessState) =>
    s === 'crews'
      ? t(CREWS_KEY[actions])
      : s === 'view-only'
        ? t('collectorAccess.crewsView')
        : s === 'retick'
          ? t('collectorAccess.stateRetick')
          : s === 'waiting'
            ? t('collectorAccess.stateWaiting')
            : t('collectorAccess.stateOwn');
  return (
    <div className="mt-5 border-t border-border pt-4" aria-labelledby="layer-access-title">
      <h4 id="layer-access-title" className="mb-2 text-2xs font-medium uppercase tracking-wide text-muted">
        {t('collectorAccess.layerSummaryTitle')}
      </h4>
      <ul className="divide-y divide-border text-sm">
        {summary.rows.map((r) => {
          const attention = r.state === 'retick' || r.state === 'waiting';
          return (
            <li key={r.ref} className="py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                <span className="font-medium text-ink-0">{r.title}</span>
                <span className={attention ? 'text-xs text-warn' : 'text-xs text-muted'}>{stateText(r.state)}</span>
              </div>
              {r.ownEditors > 0 && (
                <p className="mt-0.5 text-2xs text-muted">
                  {t(r.ownEditors === 1 ? 'collectorAccess.ownEditorsOne' : 'collectorAccess.ownEditorsOther', {
                    count: r.ownEditors,
                  })}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {summary.hidden > 0 && (
        <p className="mt-2 text-2xs text-muted">
          {t(summary.hidden === 1 ? 'collectorAccess.summaryHiddenOne' : 'collectorAccess.summaryHiddenOther', {
            count: summary.hidden,
          })}
        </p>
      )}
      {mapId ? (
        <p className="mt-2 text-xs">
          <Link href={`/items/${mapId}`} className="text-accent hover:underline">
            {t('collectorAccess.changeOnMap')}
          </Link>
        </p>
      ) : null}
    </div>
  );
}

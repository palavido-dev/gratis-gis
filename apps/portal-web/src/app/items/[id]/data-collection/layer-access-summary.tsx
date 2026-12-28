// SPDX-License-Identifier: AGPL-3.0-or-later
'use client';

import Link from 'next/link';
import { resolveCollectorAccess, type CollectorActions } from '@gratis-gis/shared-types';
import { useT } from '@/lib/i18n/locale-context';

export type LayerAccessState = 'crews' | 'view-only' | 'retick' | 'waiting' | 'own' | 'paused';
export type LayerPause = 'owner' | 'settings' | 'marker' | 'area' | 'editing-off' | 'unavailable' | 'map';

export interface LayerAccessSummaryData {
  rows: Array<{ ref: string; title: string; state: LayerAccessState; pause?: LayerPause; ownEditors?: number; shape: boolean }>;
  hidden: number;
  hasShape: boolean;
  /** The map is deleted or its owner cannot open it: crews can only view. */
  mapGone?: boolean;
}

/** What the saved collector setting lets crews do, as one of the four actions. */
export function collectorActionsOf(data: unknown): CollectorActions {
  const a = resolveCollectorAccess(data as { collectorAccess?: unknown } | null);
  return a.canDelete ? 'add-edit-delete' : a.canEdit ? 'add-edit' : a.canAdd ? 'add' : 'none';
}

const PAUSE_KEY: Record<LayerPause, string> = {
  owner: 'collectorAccess.pausedOwner',
  settings: 'collectorAccess.pausedSettings',
  marker: 'collectorAccess.pausedMarker',
  area: 'collectorAccess.pausedArea',
  'editing-off': 'collectorAccess.pausedEditingOff',
  unavailable: 'collectorAccess.pausedUnavailable',
  map: 'collectorAccess.pausedMap',
};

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
  const stateText = (s: LayerAccessState, pause?: LayerPause) =>
    s === 'paused'
      ? t('collectorAccess.statePaused')
      : s === 'crews'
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
      {summary.mapGone ? (
        <p className="mb-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-sm text-text">
          {t('collectorAccess.pausedMap')}
        </p>
      ) : null}
      <ul className="divide-y divide-border text-sm">
        {summary.rows.map((r) => {
          const attention = r.state === 'retick' || r.state === 'waiting' || r.state === 'paused';
          return (
            <li key={r.ref} className="py-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                <span className="font-medium text-ink-0">{r.title}</span>
                <span className={attention ? 'text-xs text-warn' : 'text-xs text-muted'}>{stateText(r.state, r.pause)}</span>
              </div>
              {r.state === 'paused' && r.pause ? (
                <p className="mt-0.5 text-2xs text-warn">{t(PAUSE_KEY[r.pause])}</p>
              ) : null}
              {r.ownEditors !== undefined && r.ownEditors > 0 && (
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

/** The wording of the note under Share: what the people a collection is shared with can do through it. */
export interface CollectionNote {
  /** 'none' lends nothing; otherwise the phrase for what people can do. */
  what: 'none' | 'add' | 'addEdit' | 'addEditDelete' | 'addEditOwn' | 'addEditDeleteOwn';
  /** Where it applies: layers the map marks editable, or the layers the collection uses. */
  where: 'marked' | 'used' | 'forms';
}

export function collectionNoteOf(data: unknown): CollectionNote {
  const a = resolveCollectorAccess(data as { collectorAccess?: unknown } | null);
  const d = (data ?? {}) as { mapId?: unknown; layerMarks?: unknown };
  const hasMap = typeof d.mapId === 'string' && d.mapId.length > 0;
  const where = !hasMap ? 'forms' : d.layerMarks === 'map' ? 'marked' : 'used';
  const own = a.rows === 'own';
  const what = !a.canAdd
    ? 'none'
    : a.canDelete
      ? own
        ? 'addEditDeleteOwn'
        : 'addEditDelete'
      : a.canEdit
        ? own
          ? 'addEditOwn'
          : 'addEdit'
        : 'add';
  return { what, where };
}
